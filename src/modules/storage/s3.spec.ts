import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { BadRequestException } from '@nestjs/common';
import { StorageController } from './s3.controller';
import { S3Service } from './s3.service';
import { ClipsService } from './clips.service';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { EdgeApiKeyGuard } from '../../common/guards/edge-api-key-guard';

// Plain objects of jest.Mock properties (not class methods), so
// `expect(mockS3Service.foo)` doesn't trigger @typescript-eslint/unbound-method.
const createS3Mock = () => ({
  generatePresignedUploadUrl: jest.fn().mockResolvedValue('https://upload-url'),
  createMultipartUpload: jest.fn().mockResolvedValue('upload-id-123'),
  generatePresignedPartUrls: jest
    .fn()
    .mockResolvedValue([{ partNumber: 1, url: 'url-1' }]),
  completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
  generatePresignedDownloadUrl: jest
    .fn()
    .mockResolvedValue('https://download-url'),
});

const createClipsMock = () => ({
  countClips: jest
    .fn()
    .mockResolvedValue({ total_clips: 0, total_incidents: 0 }),
  findClips: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
});

const createConfigMock = () => ({
  getOrThrow: jest.fn().mockReturnValue('mock-bucket'),
});

describe('StorageController (Integration)', () => {
  let controller: StorageController;
  let mockS3Service: ReturnType<typeof createS3Mock>;
  let mockClipsService: ReturnType<typeof createClipsMock>;
  let mockConfig: ReturnType<typeof createConfigMock>;

  beforeEach(async () => {
    mockS3Service = createS3Mock();
    mockClipsService = createClipsMock();
    mockConfig = createConfigMock();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [StorageController],
      providers: [
        { provide: S3Service, useValue: mockS3Service },
        { provide: ClipsService, useValue: mockClipsService },
        { provide: ConfigService, useValue: mockConfig },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(EdgeApiKeyGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<StorageController>(StorageController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('User Uploads', () => {
    test('POST /profile-image/upload-url should validate image extension and return URL', async () => {
      const dto = { contentType: 'image/jpeg', fileSize: 1000 };
      const result = await controller.getProfileImageUploadUrl(dto, 'user-123');

      expect(result).toEqual({
        uploadUrl: 'https://upload-url',
        objectKey: 'users/user-123/avatar.jpeg',
      });
      expect(mockS3Service.generatePresignedUploadUrl).toHaveBeenCalledWith(
        'mock-bucket',
        'users/user-123/avatar.jpeg',
        'image/jpeg',
        1000,
      );
    });

    test('POST /profile-image/upload-url should reject invalid extensions', async () => {
      const dto = { contentType: 'application/pdf', fileSize: 1000 };

      await expect(
        controller.getProfileImageUploadUrl(dto, 'user-123'),
      ).rejects.toThrow(BadRequestException);
    });

    test('POST /evidence/upload-url should handle optional incidentId', async () => {
      const dto = { contentType: 'image/jpeg', fileSize: 1000 };

      await controller.getEvidenceUploadUrl(dto, 'user-123', 'incident-456');

      expect(mockS3Service.generatePresignedUploadUrl).toHaveBeenCalledWith(
        'mock-bucket',
        expect.stringContaining('incidents/incident-456/evidence_user-123'),
        'image/jpeg',
        1000,
      );
    });
  });

  describe('Multipart Uploads', () => {
    test('POST /evidence/multipart/initiate should validate extension and return uploadId', async () => {
      const dto = { fileName: 'video.mp4', contentType: 'video/mp4' };

      const result = await controller.initiateEvidenceUpload(
        dto,
        'user-123',
        'incident-456',
      );

      expect(result).toEqual({
        uploadId: 'upload-id-123',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        objectKey: expect.stringContaining('incident-456'),
      });
      expect(mockS3Service.createMultipartUpload).toHaveBeenCalled();
    });

    test('POST /evidence/multipart/complete should delegate to S3Service', async () => {
      const dto = {
        key: 'key',
        uploadId: 'id',
        parts: [{ ETag: 'tag', PartNumber: 1 }],
      };

      const result = await controller.completeEvidenceUpload(dto);

      expect(result).toEqual({ objectKey: 'key', success: true });
      expect(mockS3Service.completeMultipartUpload).toHaveBeenCalledWith(
        'mock-bucket',
        'key',
        'id',
        dto.parts,
      );
    });
  });

  describe('Clips Gallery', () => {
    test('GET /clips should format pagination response', async () => {
      mockClipsService.findClips.mockResolvedValue({
        items: [],
        nextCursor: 'next-123',
      });

      const result = await controller.getClips('user-123', '10', 'cursor-abc');

      expect(mockClipsService.findClips).toHaveBeenCalledWith('user-123', {
        limit: 10,
        cursor: 'cursor-abc',
      });
      expect(result.nextCursor).toBe('next-123');
    });
  });

  describe('Downloads', () => {
    test('GET /download-url should reject path traversal', async () => {
      await expect(
        controller.getDownloadUrl('../etc/passwd', 'evidence'),
      ).rejects.toThrow('Invalid object key');
    });

    test('GET /download-url should generate URL for evidence bucket', async () => {
      mockConfig.getOrThrow.mockReturnValue('evidence-bucket');

      const result = await controller.getDownloadUrl('valid-key', 'evidence');

      expect(result).toEqual({ downloadUrl: 'https://download-url' });
      expect(mockS3Service.generatePresignedDownloadUrl).toHaveBeenCalledWith(
        'evidence-bucket',
        'valid-key',
      );
    });
  });

  describe('Edge Uploads', () => {
    test('POST /edge/evidence/upload-url should generate URL using hardware serial', async () => {
      const dto = {
        hardware_serial: 'BANTAI-CAM-001',
        contentType: 'image/jpeg',
        fileName: 'snap.jpg',
      };

      const result = await controller.getEdgeEvidenceUploadUrl(dto);

      expect(result.objectKey).toContain('unlinked/BANTAI-CAM-001/evidence_');
      expect(mockS3Service.generatePresignedUploadUrl).toHaveBeenCalled();
    });

    test('POST /edge/evidence/multipart/initiate should handle mp4 files', async () => {
      const dto = {
        hardware_serial: 'BANTAI-CAM-001',
        contentType: 'video/mp4',
        fileName: 'dashcam.mp4',
      };

      const result = await controller.initiateEdgeUpload(dto);

      expect(result.uploadId).toBe('upload-id-123');
      expect(result.objectKey).toContain('.mp4');
    });
  });
});
