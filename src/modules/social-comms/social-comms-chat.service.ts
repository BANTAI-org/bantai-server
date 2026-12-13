import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SocialCommsChatRepository } from './social-comms-chat.repository';
import {
  SocialChannelResponseDto,
  SocialMessageResponseDto,
} from './dto/social-comms.dto';

export const SocialCommsEvents = {
  MESSAGE_NEW: 'social.message_new',
} as const;

@Injectable()
export class SocialCommsChatService {
  private readonly logger = new Logger(SocialCommsChatService.name);

  constructor(
    private readonly repo: SocialCommsChatRepository,
    private readonly events: EventEmitter2,
  ) {}

  async getMyOperatorLounge(userId: string): Promise<SocialChannelResponseDto> {
    const operator = await this.repo.getDriverOperator(userId);

    if (!operator) {
      throw new NotFoundException(
        'Driver profile not found. Please complete your profile.',
      );
    }

    if (operator === 'independent') {
      throw new ForbiddenException(
        'Independent riders do not have operator lounges.',
      );
    }

    const lounge = await this.repo.findOperatorLounge(operator);
    if (!lounge) {
      throw new NotFoundException(`No lounge found for operator: ${operator}`);
    }

    lounge.is_joined = await this.repo.isParticipant(lounge.id, userId);
    return lounge;
  }

  async joinLounge(channelId: string, userId: string): Promise<void> {
    const lounge = await this.repo.findChannelById(channelId);
    if (!lounge) {
      throw new NotFoundException('Lounge not found.');
    }

    const operator = await this.repo.getDriverOperator(userId);
    if (operator !== lounge.operator_name) {
      throw new ForbiddenException(
        `You cannot join the ${lounge.operator_name} lounge.`,
      );
    }

    await this.repo.joinChannel(channelId, userId);
    this.logger.log(`User ${userId} joined social lounge ${channelId}`);
  }

  /**
   * Explicit "leave the lounge" flow.
   *
   * Idempotent — calling it when the user is not a member is a no-op.
   * Called from `POST /social-comms/chat/:channelId/leave`.
   *
   * Once `left_at` is set, `isParticipant()` returns false for this pair,
   * which means:
   *   - The `social-comms` socket handshake rejects any reconnect attempt.
   *   - `sendMessage` / `getMessages` return 403 for this user.
   *
   * The client is expected to disconnect its `social-comms` socket after
   * this returns. If the user is joining an incident channel immediately
   * after (per the priority rule in the app), the flow is:
   *
   *   POST /social-comms/chat/:channelId/leave   ← this call
   *   disconnect social-comms socket
   *   POST /comms/:incidentId/join
   *   connect comms socket
   *
   * The two systems are independent — no server-side coupling, no event
   * coordination. The only shared primitive is the JWT.
   *
   * 404 when the channel does not exist, mirroring the incident comms
   * `leaveChannel` convention. Once the channel is known to exist, a
   * non-member call is treated as a successful no-op.
   */
  async leaveLounge(channelId: string, userId: string): Promise<void> {
    const lounge = await this.repo.findChannelById(channelId);
    if (!lounge) {
      throw new NotFoundException('Lounge not found.');
    }

    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      // Already left, or never joined. Either way the user's intent (not be
      // in the lounge) is satisfied.
      return;
    }

    await this.repo.removeParticipant(channelId, userId);
    this.logger.log(`User ${userId} left social lounge ${channelId}.`);
  }

  async sendMessage(
    channelId: string,
    senderId: string,
    content: string,
  ): Promise<SocialMessageResponseDto> {
    const isMember = await this.repo.isParticipant(channelId, senderId);
    if (!isMember) {
      throw new ForbiddenException(
        'You must join the lounge before sending messages.',
      );
    }

    const message = await this.repo.saveMessage(channelId, senderId, content);

    this.events.emit(SocialCommsEvents.MESSAGE_NEW, { channelId, message });

    return message;
  }

  async getMessages(
    channelId: string,
    userId: string,
    limit: number = 50,
  ): Promise<SocialMessageResponseDto[]> {
    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      throw new ForbiddenException(
        'You must join the lounge to view messages.',
      );
    }
    return this.repo.getMessageHistory(channelId, limit);
  }
}
