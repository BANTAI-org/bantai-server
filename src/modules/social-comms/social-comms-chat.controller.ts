import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  Query,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/role.decorator';
import { Role } from '../../common/enums/role-enum';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SocialCommsChatService } from './social-comms-chat.service';
import {
  SendMessageDto,
  SocialChannelResponseDto,
  SocialMessageResponseDto,
} from './dto/social-comms.dto';

@ApiTags('Social Comms')
@ApiBearerAuth('access-token')
@Controller('social-comms/chat')
@UseGuards(JwtGuard, RolesGuard)
export class SocialCommsChatController {
  constructor(private readonly service: SocialCommsChatService) {}

  @Get('my-lounge')
  @Roles(Role.DRIVER)
  @ApiOperation({
    summary: "Get the driver's operator lounge",
    description:
      "Retrieves the chat lounge associated with the driver's service provider (e.g., Angkas, Joyride). Returns 403 for independent riders.",
  })
  @ApiResponse({
    status: 200,
    description: 'Lounge details returned successfully.',
    type: SocialChannelResponseDto,
  })
  @ApiResponse({
    status: 403,
    description: 'Independent riders do not have lounges.',
  })
  @ApiResponse({
    status: 404,
    description: 'Driver profile or lounge not found.',
  })
  async getMyLounge(
    @CurrentUser('sub') userId: string,
  ): Promise<SocialChannelResponseDto> {
    return this.service.getMyOperatorLounge(userId);
  }

  @Post(':channelId/join')
  @HttpCode(HttpStatus.OK)
  @Roles(Role.DRIVER)
  @ApiOperation({ summary: 'Join the operator lounge' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({ status: 200, description: 'Successfully joined the lounge.' })
  @ApiResponse({
    status: 403,
    description: "Cannot join another operator's lounge.",
  })
  @ApiResponse({ status: 404, description: 'Lounge not found.' })
  async join(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
  ): Promise<{ success: boolean }> {
    await this.service.joinLounge(channelId, userId);
    return { success: true };
  }

  /**
   * Explicit leave endpoint.
   *
   * Closes the `social_participant` row (`left_at = now()`), which makes
   * `isParticipant()` return false for this user. That in turn:
   *   - Rejects any reconnect attempt on the `social-comms` socket.
   *   - Blocks `sendMessage` / `getMessages` (both throw 403).
   *
   * Primary client flow that uses this: a driver is in their operator
   * lounge, receives an incident push on the `incidents` namespace, calls
   * this endpoint, disconnects the `social-comms` socket, and joins the
   * incident channel via `POST /comms/:incidentId/join`. The two systems
   * share nothing on the server side — coordination is purely on the
   * client.
   *
   * Idempotent: calling it when already outside the lounge is a no-op.
   */
  @Post(':channelId/leave')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles(Role.DRIVER)
  @ApiOperation({
    summary: 'Leave the operator lounge',
    description:
      'Idempotent. Marks the caller as having left the lounge so the social-comms socket handshake will reject reconnection and message endpoints return 403. The client should disconnect its social-comms socket after this returns. Calling it when already outside the lounge is a no-op.',
  })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({ status: 204, description: 'Left the lounge.' })
  @ApiResponse({ status: 404, description: 'Lounge not found.' })
  async leave(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
  ): Promise<void> {
    await this.service.leaveLounge(channelId, userId);
  }

  @Post(':channelId/messages')
  @Roles(Role.DRIVER)
  @ApiOperation({ summary: 'Send a message to the lounge' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiResponse({
    status: 201,
    description: 'Message sent successfully.',
    type: SocialMessageResponseDto,
  })
  @ApiResponse({ status: 403, description: 'User has not joined the lounge.' })
  async sendMessage(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @Body() dto: SendMessageDto,
    @CurrentUser('sub') userId: string,
  ): Promise<SocialMessageResponseDto> {
    return this.service.sendMessage(channelId, userId, dto.content);
  }

  @Get(':channelId/messages')
  @Roles(Role.DRIVER)
  @ApiOperation({ summary: 'Get chat history for a lounge' })
  @ApiParam({ name: 'channelId', description: 'Channel UUID', format: 'uuid' })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Max messages to return (default 50)',
  })
  @ApiResponse({
    status: 200,
    description: 'Chat history returned.',
    type: [SocialMessageResponseDto],
  })
  @ApiResponse({ status: 403, description: 'User has not joined the lounge.' })
  async getMessages(
    @Param('channelId', ParseUUIDPipe) channelId: string,
    @CurrentUser('sub') userId: string,
    @Query('limit') limit?: string,
  ): Promise<SocialMessageResponseDto[]> {
    return this.service.getMessages(
      channelId,
      userId,
      limit ? parseInt(limit, 10) : 50,
    );
  }
}
