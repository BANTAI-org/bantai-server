import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiBody,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiExtraModels,
  getSchemaPath,
} from '@nestjs/swagger';
import { S3Service } from './s3.service';
import { ClipsService } from './clips.service';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { EdgeApiKeyGuard } from '../../common/guards/edge-api-key-guard';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/role.decorator';
import { ApiRoles } from '../../common/decorators/api-roles.decorator';
import { Role } from '../../common/enums/role-enum';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ConfigService } from '@nestjs/config';

import { RequestUploadUrlDto } from './dto/request-upload-url.dto';
import {
  InitiateMultipartDto,
  SignPartsDto,
  CompleteMultipartDto,
} from './dto/multipart-evidence.dto';
import { EdgeUploadUrlDto } from './dto/edge-upload.dto';
import { ClipCountResponseDto, ClipGroupWithUrlsDto } from './dto/clips.dto';
import { CursorPageResponseDto } from '../incidents/dto/cursor-page-response.dto';

const ALLOWED_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp'];
const ALLOWED_EVIDENCE_EXTENSIONS = [
  'mp4',
  'mov',
  'webm',
  'jpg',
  'jpeg',
  'png',
];

@ApiTags('Storage')
@ApiBearerAuth()
@ApiExtraModels(CursorPageResponseDto, ClipGroupWithUrlsDto)
@Controller('storage')
@UseGuards(JwtGuard, RolesGuard)
export class StorageController {
  constructor(
    private readonly s3Service: S3Service,
    private readonly clipsService: ClipsService,
    private readonly configService: ConfigService,
  ) {}

  // =====================================================================
  // USER UPLOADS (Authenticated via JWT)
  // =====================================================================

  @Post('profile-image/upload-url')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({ summary: 'Get a presigned URL to upload a profile image' })
  @ApiBody({ type: RequestUploadUrlDto })
  @ApiResponse({
    status: 201,
    description: 'Returns the upload URL and object key',
  })
  @ApiResponse({ status: 400, description: 'Invalid image upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getProfileImageUploadUrl(
    @Body() dto: RequestUploadUrlDto,
    @CurrentUser('sub') userId: string,
  ): Promise<{ uploadUrl: string; objectKey: string }> {
    const rawExtension = dto.contentType.split('/')[1]?.toLowerCase() || '';
    const extension = rawExtension.split('+')[0];

    if (!ALLOWED_IMAGE_EXTENSIONS.includes(extension)) {
      throw new BadRequestException(
        `Invalid image type. Allowed: ${ALLOWED_IMAGE_EXTENSIONS.join(', ')}`,
      );
    }

    const key = `users/${userId}/avatar.${extension}`;
    const bucket = this.configService.getOrThrow<string>(
      'R2_BUCKET_PROFILE_IMAGES',
    );

    const url = await this.s3Service.generatePresignedUploadUrl(
      bucket,
      key,
      dto.contentType,
      dto.fileSize,
    );
    return { uploadUrl: url, objectKey: key };
  }

  @Post('evidence/upload-url')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({
    summary: 'Get a presigned URL to upload a single evidence image',
    description:
      'Used for quick uploads of scene photos by responders or drivers.',
  })
  @ApiBody({ type: RequestUploadUrlDto })
  @ApiQuery({
    name: 'incidentId',
    required: false,
    description: 'Link the image to an incident',
  })
  @ApiResponse({
    status: 201,
    description: 'Returns the upload URL and object key',
  })
  @ApiResponse({ status: 400, description: 'Invalid evidence image type' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getEvidenceUploadUrl(
    @Body() dto: RequestUploadUrlDto,
    @CurrentUser('sub') userId: string,
    @Query('incidentId') incidentId?: string,
  ): Promise<{ uploadUrl: string; objectKey: string }> {
    const rawExtension = dto.contentType.split('/')[1]?.toLowerCase() || '';
    const extension = rawExtension.split('+')[0];

    if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension)) {
      throw new BadRequestException(
        `Invalid image type. Allowed: jpg, jpeg, png, webp`,
      );
    }

    const folder = incidentId
      ? `incidents/${incidentId}`
      : `unlinked/${userId}`;
    const key = `${folder}/evidence_${userId}_${Date.now()}.${extension}`;

    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');

    const url = await this.s3Service.generatePresignedUploadUrl(
      bucket,
      key,
      dto.contentType,
      dto.fileSize,
    );
    return { uploadUrl: url, objectKey: key };
  }

  @Post('evidence/multipart/initiate')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({
    summary: 'Step 1: Initiate a multipart upload for large videos',
  })
  @ApiBody({ type: InitiateMultipartDto })
  @ApiQuery({
    name: 'incidentId',
    required: false,
    description: 'Link the video to an incident',
  })
  @ApiResponse({
    status: 201,
    description: 'Returns the uploadId and objectKey',
  })
  @ApiResponse({ status: 400, description: 'Invalid upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async initiateEvidenceUpload(
    @Body() dto: InitiateMultipartDto,
    @CurrentUser('sub') userId: string,
    @Query('incidentId') incidentId?: string,
  ): Promise<{ uploadId: string; objectKey: string }> {
    const extension = dto.fileName.split('.').pop()?.toLowerCase() || 'mp4';
    if (!ALLOWED_EVIDENCE_EXTENSIONS.includes(extension)) {
      throw new BadRequestException(
        `Invalid evidence file type. Allowed: ${ALLOWED_EVIDENCE_EXTENSIONS.join(', ')}`,
      );
    }

    const key = incidentId
      ? `incidents/${incidentId}/evidence_${userId}_${Date.now()}.${extension}`
      : `unlinked/${userId}/evidence_${userId}_${Date.now()}.${extension}`;

    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    const uploadId = await this.s3Service.createMultipartUpload(
      bucket,
      key,
      dto.contentType,
    );
    return { uploadId, objectKey: key };
  }

  @Post('evidence/multipart/sign-parts')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({ summary: 'Step 2: Get presigned URLs for the video chunks' })
  @ApiBody({ type: SignPartsDto })
  @ApiResponse({
    status: 201,
    description: 'Returns an array of part numbers and their presigned URLs',
  })
  @ApiResponse({ status: 400, description: 'Invalid multipart upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async signEvidenceParts(
    @Body() dto: SignPartsDto,
  ): Promise<{ urls: { partNumber: number; url: string }[] }> {
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    const urls = await this.s3Service.generatePresignedPartUrls(
      bucket,
      dto.key,
      dto.uploadId,
      dto.partNumbers,
    );
    return { urls };
  }

  @Post('evidence/multipart/complete')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({ summary: 'Step 3: Complete the upload by sending the ETags' })
  @ApiBody({ type: CompleteMultipartDto })
  @ApiResponse({
    status: 201,
    description: 'Successfully merged all chunks into one video file',
  })
  @ApiResponse({ status: 400, description: 'Invalid multipart upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async completeEvidenceUpload(
    @Body() dto: CompleteMultipartDto,
  ): Promise<{ objectKey: string; success: boolean }> {
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    await this.s3Service.completeMultipartUpload(
      bucket,
      dto.key,
      dto.uploadId,
      dto.parts,
    );
    return { objectKey: dto.key, success: true };
  }

  // =====================================================================
  // CLIPS GALLERY (Authenticated via JWT)
  // =====================================================================

  @Get('clips/count')
  @Roles(Role.DRIVER)
  @ApiRoles(Role.DRIVER)
  @ApiOperation({
    summary: 'Get total clip count for the authenticated driver',
  })
  @ApiResponse({
    status: 200,
    description: 'Clip count returned',
    type: ClipCountResponseDto,
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getClipsCount(
    @CurrentUser('sub') driverId: string,
  ): Promise<ClipCountResponseDto> {
    return this.clipsService.countClips(driverId);
  }

  @Get('clips')
  @Roles(Role.DRIVER)
  @ApiRoles(Role.DRIVER)
  @ApiOperation({
    summary: 'List clips stored for the authenticated driver',
    description:
      'Cursor-paginated, grouped by incident. Each clip includes a presigned download URL (1h TTL).',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiResponse({
    status: 200,
    description: 'Clip page returned',
    schema: {
      allOf: [
        { $ref: getSchemaPath(CursorPageResponseDto) },
        {
          properties: {
            items: {
              type: 'array',
              items: { $ref: getSchemaPath(ClipGroupWithUrlsDto) },
            },
          },
        },
      ],
    },
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getClips(
    @CurrentUser('sub') driverId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<CursorPageResponseDto<ClipGroupWithUrlsDto>> {
    const page = await this.clipsService.findClips(driverId, {
      limit: limit ? parseInt(limit, 10) : undefined,
      cursor,
    });
    return CursorPageResponseDto.from(page, (group) => group);
  }

  @Get('download-url')
  @Roles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER)
  @ApiOperation({ summary: 'Get a presigned URL to view an image or video' })
  @ApiQuery({ name: 'key', required: true, description: 'The R2 object key' })
  @ApiQuery({ name: 'bucket', required: true, enum: ['profile', 'evidence'] })
  @ApiResponse({ status: 200, description: 'Returns the secure download URL' })
  @ApiResponse({ status: 400, description: 'Invalid bucket or object key' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  async getDownloadUrl(
    @Query('key') key: string,
    @Query('bucket') bucketType: 'profile' | 'evidence',
  ): Promise<{ downloadUrl: string }> {
    if (key.includes('..')) {
      throw new BadRequestException('Invalid object key');
    }

    let bucketName: string;
    if (bucketType === 'evidence') {
      bucketName = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    } else if (bucketType === 'profile') {
      bucketName = this.configService.getOrThrow<string>(
        'R2_BUCKET_PROFILE_IMAGES',
      );
    } else {
      throw new BadRequestException(
        'Invalid bucket specified. Use "profile" or "evidence".',
      );
    }

    const url = await this.s3Service.generatePresignedDownloadUrl(
      bucketName,
      key,
    );
    return { downloadUrl: url };
  }

  // =====================================================================
  // EDGE AI UPLOADS (Authenticated via RSA Token, NOT JWT)
  // =====================================================================

  /**
   * @description Route endpoint for edge uploads, uses RSA not jwt.
   */

  @Post('edge/evidence/upload-url')
  @Public()
  @UseGuards(EdgeApiKeyGuard)
  @ApiOperation({
    summary:
      'Edge Container: Get a presigned URL to upload a single evidence image',
  })
  @ApiBody({ type: EdgeUploadUrlDto })
  @ApiResponse({
    status: 201,
    description: 'Returns the upload URL and object key',
  })
  @ApiResponse({ status: 400, description: 'Invalid evidence image type' })
  @ApiResponse({ status: 401, description: 'Unauthorized Edge Token' })
  async getEdgeEvidenceUploadUrl(
    @Body() dto: EdgeUploadUrlDto,
  ): Promise<{ uploadUrl: string; objectKey: string }> {
    const rawExtension = dto.contentType.split('/')[1]?.toLowerCase() || '';
    const extension = rawExtension.split('+')[0];

    if (!['jpg', 'jpeg', 'png', 'webp'].includes(extension)) {
      throw new BadRequestException(
        `Invalid image type. Allowed: jpg, jpeg, png, webp`,
      );
    }

    const key = `unlinked/${dto.hardware_serial}/evidence_${Date.now()}.${extension}`;
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');

    const url = await this.s3Service.generatePresignedUploadUrl(
      bucket,
      key,
      dto.contentType,
      0, // File size not strictly required for PutObject
    );
    return { uploadUrl: url, objectKey: key };
  }

  @Post('edge/evidence/multipart/initiate')
  @Public()
  @UseGuards(EdgeApiKeyGuard)
  @ApiOperation({
    summary: 'Edge Container: Step 1 - Initiate multipart upload',
  })
  @ApiBody({ type: EdgeUploadUrlDto })
  @ApiResponse({
    status: 201,
    description: 'Returns the uploadId and objectKey',
  })
  @ApiResponse({ status: 400, description: 'Invalid upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized Edge Token' })
  async initiateEdgeUpload(
    @Body() dto: EdgeUploadUrlDto,
  ): Promise<{ uploadId: string; objectKey: string }> {
    const extension = dto.fileName.split('.').pop()?.toLowerCase() || 'mp4';
    if (!ALLOWED_EVIDENCE_EXTENSIONS.includes(extension)) {
      throw new BadRequestException(
        `Invalid evidence file type. Allowed: ${ALLOWED_EVIDENCE_EXTENSIONS.join(', ')}`,
      );
    }

    const key = `unlinked/${dto.hardware_serial}/evidence_${Date.now()}.${extension}`;
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');

    const uploadId = await this.s3Service.createMultipartUpload(
      bucket,
      key,
      dto.contentType,
    );
    return { uploadId, objectKey: key };
  }

  @Post('edge/evidence/multipart/sign-parts')
  @Public()
  @UseGuards(EdgeApiKeyGuard)
  @ApiOperation({ summary: 'Edge Container: Step 2 - Sign chunks' })
  @ApiBody({ type: SignPartsDto })
  @ApiResponse({
    status: 201,
    description: 'Returns an array of part numbers and their presigned URLs',
  })
  @ApiResponse({ status: 400, description: 'Invalid multipart upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized Edge Token' })
  async signEdgeParts(
    @Body() dto: SignPartsDto,
  ): Promise<{ urls: { partNumber: number; url: string }[] }> {
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    const urls = await this.s3Service.generatePresignedPartUrls(
      bucket,
      dto.key,
      dto.uploadId,
      dto.partNumbers,
    );
    return { urls };
  }

  @Post('edge/evidence/multipart/complete')
  @Public()
  @UseGuards(EdgeApiKeyGuard)
  @ApiOperation({ summary: 'Edge Container: Step 3 - Complete upload' })
  @ApiBody({ type: CompleteMultipartDto })
  @ApiResponse({
    status: 201,
    description: 'Successfully merged all chunks into one video file',
  })
  @ApiResponse({ status: 400, description: 'Invalid multipart upload request' })
  @ApiResponse({ status: 401, description: 'Unauthorized Edge Token' })
  async completeEdgeUpload(
    @Body() dto: CompleteMultipartDto,
  ): Promise<{ objectKey: string; success: boolean }> {
    const bucket = this.configService.getOrThrow<string>('R2_BUCKET_EVIDENCES');
    await this.s3Service.completeMultipartUpload(
      bucket,
      dto.key,
      dto.uploadId,
      dto.parts,
    );
    return { objectKey: dto.key, success: true };
  }
}
