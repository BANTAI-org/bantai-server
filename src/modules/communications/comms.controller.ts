import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  UseGuards,
  Query,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiBody,
  getSchemaPath,
} from '@nestjs/swagger';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/role.decorator';
import { ApiRoles } from '../../common/decorators/api-roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '../../common/enums/role-enum';
import { CommsService } from './comms.service';
import {
  JoinChannelDto,
  SendMessageDto,
  JoinChannelResponseDto,
  ParticipantDto,
  RadioQueueItemDto,
  CommMessageResponseDto,
  ActiveChannelResponseDto,
  RequestMicDto,
} from './dto/comms.dto';
import { CommMessage } from './interfaces/comms-message.interface';

const ANY_USER = [Role.DRIVER, Role.RESPONDER, Role.ADMIN, Role.SUPER];

@ApiTags('Communications')
@ApiBearerAuth('access-token')
@Controller('comms')
@UseGuards(JwtGuard, RolesGuard)
export class CommsController {
  constructor(private readonly commsService: CommsService) {}

  @Get('active')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'Get the current active comms channel for the user',
    description:
      'Used when a user returns to the Comms tab to re-fetch the room state.',
  })
  @ApiResponse({
    status: 200,
    description: 'Active channel returned (or null if none)',
    schema: {
      nullable: true,
      allOf: [{ $ref: getSchemaPath(ActiveChannelResponseDto) }],
    },
  })
  async getActiveChannel(
    @CurrentUser('sub') userId: string,
  ): Promise<ActiveChannelResponseDto | null> {
    return this.commsService.getActiveChannel(userId);
  }

  @Post(':incidentId/join')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'Join a tactical channel and get a RealtimeKit token',
    description:
      'Victim, responders, admins and super may always join. Peer drivers may join in notified / acknowledged / en_route / on_scene state — but cannot talk (PTT or chat) until en_route. Strangers and stood_down peers cannot join.',
  })
  @ApiParam({
    name: 'incidentId',
    description: 'Incident UUID',
    format: 'uuid',
  })
  @ApiResponse({
    status: 201,
    description: 'Successfully joined channel',
    type: JoinChannelResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Caller is not authorized to join this channel',
  })
  @ApiResponse({
    status: 404,
    description:
      'No active comms channel for this incident, or voice channel not initialized',
  })
  @ApiResponse({
    status: 409,
    description: 'Caller is already responding to another incident',
  })
  async join(
    @Param('incidentId', ParseUUIDPipe) incidentId: string,
    @Body() dto: JoinChannelDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: Role,
  ): Promise<JoinChannelResponseDto> {
    return this.commsService.joinChannel(
      incidentId,
      userId,
      role,
      dto.displayName,
    );
  }

  @Post(':channelId/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'Leave a comms channel',
    description:
      'Idempotent. Removes the caller from the participant roster and releases any mic request. The client is expected to disconnect its comms socket after this returns. Calling it when already outside the channel is a no-op.',
  })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Left the channel' })
  @ApiResponse({ status: 404, description: 'Channel not found' })
  async leave(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
  ): Promise<void> {
    await this.commsService.leaveChannel(channelId, userId);
  }

  @Get(':channelId/participants')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'View all active participants in the channel',
    description:
      'Returns drivers with their operator details, and responders with their CC details.',
  })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'List of participants',
    type: [ParticipantDto],
  })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  async getParticipants(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
  ): Promise<ParticipantDto[]> {
    return this.commsService.getParticipants(channelId, userId);
  }

  @Get(':channelId/radio/queue')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'View the active Push-to-Talk queue',
    description: 'Returns the current speaker and everyone waiting in line.',
  })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'PTT Queue returned',
    type: [RadioQueueItemDto],
  })
  @ApiResponse({ status: 403, description: 'Not a participant' })
  async getQueue(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
  ): Promise<RadioQueueItemDto[]> {
    return this.commsService.getRadioQueue(channelId, userId);
  }

  @Post(':channelId/radio/request')
  @HttpCode(HttpStatus.OK)
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({
    summary: 'Request the microphone',
    description:
      'Victim and responders/admins/super may request OPEN_MIC for hands-free communication. Peer drivers are PTT-only. Peers must be en_route or on_scene before they can request any mode.',
  })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({
    status: 200,
    description: 'Mic requested (queued or granted)',
    schema: { type: 'object', properties: { status: { type: 'string' } } },
  })
  @ApiResponse({
    status: 403,
    description:
      'User does not have permission to speak, or invalid mode used.',
  })
  @ApiResponse({
    status: 404,
    description: 'Channel or incident context not found',
  })
  async requestMic(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body() dto: RequestMicDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: Role,
  ): Promise<{ status: string }> {
    await this.commsService.requestMic(channelId, userId, role, dto.mode);
    return { status: 'queued' };
  }

  @Post(':channelId/radio/release')
  @HttpCode(HttpStatus.OK)
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({ summary: 'Release the microphone' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        queueId: { type: 'string', format: 'uuid' },
      },
      required: ['queueId'],
    },
  })
  @ApiResponse({
    status: 200,
    description: 'Mic released successfully',
    schema: { type: 'object', properties: { status: { type: 'string' } } },
  })
  async releaseMic(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body('queueId', ParseUUIDPipe) queueId: string,
  ): Promise<{ status: string }> {
    await this.commsService.releaseMic(channelId, queueId);
    return { status: 'released' };
  }

  @Post(':channelId/messages')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({ summary: 'Send a text message to the channel' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({
    status: 201,
    description: 'Message sent successfully',
    type: CommMessageResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'User does not have permission to chat',
  })
  @ApiResponse({ status: 404, description: 'Channel not found' })
  async sendMessage(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body() dto: SendMessageDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: Role,
  ): Promise<CommMessage> {
    return this.commsService.sendMessage(channelId, userId, role, dto.content);
  }

  @Get(':channelId/messages')
  @Roles(...ANY_USER)
  @ApiRoles(...ANY_USER)
  @ApiOperation({ summary: 'Get chat history for a channel' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Max messages to return (default 50)',
    schema: { type: 'number', minimum: 1, maximum: 200, default: 50 },
  })
  @ApiResponse({
    status: 200,
    description: 'Message history returned',
    type: [CommMessageResponseDto],
  })
  async getMessages(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Query('limit') limit?: string,
  ): Promise<CommMessage[]> {
    return this.commsService.getMessageHistory(
      channelId,
      limit ? parseInt(limit, 10) : 50,
    );
  }
}
