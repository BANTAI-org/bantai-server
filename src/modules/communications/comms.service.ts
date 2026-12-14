import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { CommsRepository } from './comms.repository';
import { RealtimeKitService } from './realtimekit.service';
import { CommParticipantRole } from './enums/comms-participant-role.enum';
import { Role } from '../../common/enums/role-enum';
import { CommsEvents } from './comms.gateway';
import type { CommMessage } from './interfaces/comms-message.interface';
import { IncidentEvents } from '../incidents/events/incident-events';
import type {
  IncidentCreatedEvent,
  IncidentStatusChangedEvent,
} from '../incidents/events/incident-events';
import { IncidentStatus } from '../incidents/enums/incident-status.enum';
import {
  ParticipantDto,
  RadioQueueItemDto,
  ActiveChannelResponseDto,
  JoinChannelResponseDto,
} from './dto/comms.dto';

/**
 * Drops `null` / `undefined` fields from a plain object before it is
 * embedded into the Cloudflare RealtimeKit participant record.
 *
 * Why: `ParticipantDto` has 7 nullable columns (avatar_url,
 * service_provider, service_id, rank, agency, command_center_id,
 * command_center_name). For a victim driver on their own incident, most of
 * those are NULL — the object handed to `custom_participant_data` is
 * mostly nulls. Some Cloudflare RealtimeKit versions have been known to
 * reject or mangle payloads that contain explicit nulls, so we strip them.
 * Absent keys are indistinguishable from nulls in the CF record anyway.
 */
function stripNulls(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

@Injectable()
export class CommsService {
  private readonly logger = new Logger(CommsService.name);

  constructor(
    private readonly repo: CommsRepository,
    private readonly realtimeKit: RealtimeKitService,
    private readonly events: EventEmitter2,
  ) {}

  @OnEvent(IncidentEvents.CREATED)
  async handleIncidentCreated(event: IncidentCreatedEvent): Promise<void> {
    const channelName = `Incident ${event.incidentId.substring(0, 8)} - ${event.threatType}`;

    this.logger.log(
      `[Comms] Received CREATED event for incident ${event.incidentId}. Creating channel...`,
    );

    try {
      const channelId = await this.repo.createIncidentChannel(
        event.incidentId,
        channelName,
      );
      this.logger.log(
        `[Comms] Postgres channel created successfully: ${channelId}`,
      );

      if (event.driverId) {
        await this.repo.addParticipant(
          channelId,
          event.driverId,
          CommParticipantRole.PEER,
        );
        this.logger.log(
          `[Comms] Auto-added victim ${event.driverId} to channel roster.`,
        );
      }

      this.logger.log(
        `[Comms] Requesting Cloudflare RealtimeKit meeting for: ${channelName}`,
      );
      const cfMeetingId = await this.realtimeKit.createMeeting(channelName);
      this.logger.log(
        `[Comms] Cloudflare meeting created successfully: ${cfMeetingId}`,
      );

      await this.repo.updateCfMeetingId(channelId, cfMeetingId);
      this.logger.log(
        `[Comms] Saved Cloudflare ID to Postgres for channel: ${channelId}`,
      );
    } catch (error) {
      this.logger.error(
        `[Comms] CRITICAL: Failed to initialize voice channel for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @OnEvent(IncidentEvents.STATUS_CHANGED)
  async handleIncidentStatusChanged(
    event: IncidentStatusChangedEvent,
  ): Promise<void> {
    if (
      event.status !== IncidentStatus.RESOLVED &&
      event.status !== IncidentStatus.CANCELLED
    ) {
      return;
    }

    try {
      const channel = await this.repo.findChannelByIncidentIncludingArchived(
        event.incidentId,
      );
      if (!channel) {
        this.logger.log(
          `[Comms] Incident ${event.incidentId} ended; no channel ever existed.`,
        );
        return;
      }

      await this.repo.cancelPendingMicRequests(channel.id);
      const affectedUserIds = await this.repo.markAllParticipantsLeft(
        channel.id,
      );

      this.events.emit(CommsEvents.CHANNEL_CLOSED, {
        channelId: channel.id,
        reason:
          event.status === IncidentStatus.RESOLVED
            ? 'incident_resolved'
            : 'incident_cancelled',
      });

      this.logger.log(
        `[Comms] Closed channel ${channel.id} for incident ${event.incidentId} (${event.status}); ${affectedUserIds.length} participant(s) removed.`,
      );
    } catch (error) {
      this.logger.error(
        `[Comms] Failed to close channel for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  async getActiveChannel(
    userId: string,
  ): Promise<ActiveChannelResponseDto | null> {
    return this.repo.findActiveChannelByUser(userId);
  }

  async joinChannel(
    incidentId: string,
    userId: string,
    userRole: Role,
    displayName: string,
  ): Promise<JoinChannelResponseDto> {
    const channel = await this.repo.findChannelByIncident(incidentId);
    if (!channel) {
      throw new NotFoundException('No active comms channel for this incident');
    }

    const canJoin = await this.repo.canUserJoinChannel(
      incidentId,
      userId,
      userRole,
    );
    if (!canJoin) {
      const busyIncidentId = await this.repo.findActiveCommitmentElsewhere(
        userId,
        incidentId,
      );
      if (busyIncidentId) {
        throw new ConflictException(
          'You are already responding to another incident. Stand down there before joining another channel.',
        );
      }
      throw new ForbiddenException(
        'You are not authorized to join this incident comms channel.',
      );
    }

    if (userRole === Role.ADMIN) {
      const isAuthorized = await this.repo.isAdminAuthorizedForIncident(
        incidentId,
        userId,
      );
      if (!isAuthorized) {
        throw new ForbiddenException(
          'You do not have permission to monitor this incident.',
        );
      }
    }

    let commsRole = CommParticipantRole.PEER;
    if (userRole === Role.RESPONDER) {
      commsRole = CommParticipantRole.RESPONDER;
    }
    if (userRole === Role.ADMIN || userRole === Role.SUPER) {
      commsRole = CommParticipantRole.OBSERVER;
    }

    await this.repo.addParticipant(channel.id, userId, commsRole);

    if (!channel.cf_meeting_id) {
      throw new NotFoundException('Voice channel not initialized');
    }

    const rawProfile = await this.repo.getUserRichProfile(userId, channel.id);
    const profile: ParticipantDto | undefined = rawProfile
      ? {
          ...rawProfile,
          joined_at: new Date(rawProfile.joined_at).toISOString(),
        }
      : undefined;

    const authToken = await this.realtimeKit.generateParticipantToken(
      channel.cf_meeting_id,
      userId,
      displayName,
      // Strip nulls from the profile before embedding it as
      // `custom_participant_data`. See the `stripNulls` doc-comment above.
      profile
        ? stripNulls(profile as unknown as Record<string, unknown>)
        : undefined,
    );

    // CRITICAL: `meetingId` MUST be the Cloudflare meeting id, NOT the
    // Postgres channelId. The RealtimeKit SDK takes both as separate
    // arguments:
    //
    //   meeting.join({ meetingId, authToken })
    //
    // Omitting `meetingId` from the response — or having the client pass
    // `channelId` instead — sends a Postgres UUID that doesn't match the
    // token's audience, and CF rejects the join server-side. `channelId`
    // is kept for bookkeeping (DB row id); `meetingId` is what the SDK
    // actually needs.
    return {
      channelId: channel.id,
      meetingId: channel.cf_meeting_id,
      authToken,
      profile,
    };
  }

  async leaveChannel(channelId: string, userId: string): Promise<void> {
    const channel = await this.repo.getChannelById(channelId);
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }

    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      return;
    }

    const micRequest = await this.repo.getActiveMicRequestForUser(
      channelId,
      userId,
    );

    if (micRequest) {
      if (micRequest.status === 'speaking') {
        await this.repo.releaseMicAtomic(channelId, micRequest.id);
      }
      await this.repo.cancelPendingMicRequests(channelId, userId);
    }

    await this.repo.removeParticipant(channelId, userId);

    if (micRequest) {
      await this.emitQueueUpdate(channelId);
    }

    this.logger.log(`[Comms] User ${userId} left channel ${channelId}.`);
  }

  async getParticipants(
    channelId: string,
    userId: string,
  ): Promise<ParticipantDto[]> {
    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a participant in this channel');
    }

    const participants = await this.repo.getParticipants(channelId);

    return participants.map((p) => ({
      ...p,
      joined_at: new Date(p.joined_at).toISOString(),
    }));
  }

  async getRadioQueue(
    channelId: string,
    userId: string,
  ): Promise<RadioQueueItemDto[]> {
    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      throw new ForbiddenException('You are not a participant in this channel');
    }

    const queue = await this.repo.getRadioQueue(channelId);
    return queue.map((q) => ({
      ...q,
      requested_at: new Date(q.requested_at).toISOString(),
    }));
  }

  async requestMic(
    channelId: string,
    userId: string,
    userRole: Role,
    mode: 'PTT' | 'OPEN_MIC',
  ): Promise<void> {
    const channel = await this.repo.getChannelById(channelId);
    if (!channel || !channel.incident_id) {
      throw new NotFoundException('Channel not found');
    }

    const incident = await this.repo.getIncidentCommsContext(
      channel.incident_id,
    );
    if (!incident) {
      throw new NotFoundException('Incident context not found');
    }

    const canComm = await this.repo.canUserCommunicate(
      channel.incident_id,
      userId,
      userRole,
    );
    if (!canComm) {
      throw new ForbiddenException(
        'You must be en route or on scene to speak.',
      );
    }

    const isVictim = incident.driver_id === userId;
    const isResponder =
      userRole === Role.RESPONDER ||
      userRole === Role.ADMIN ||
      userRole === Role.SUPER;

    if (mode === 'OPEN_MIC' && !isVictim && !isResponder) {
      throw new ForbiddenException(
        'Open Mic is only permitted for the victim and responders.',
      );
    }

    let priority = 10;
    if (isVictim) {
      priority = 200;
    } else if (isResponder) {
      priority = 100;
    }

    await this.repo.requestMicAtomic(channelId, userId, priority);

    await this.emitQueueUpdate(channelId);
  }

  async releaseMic(channelId: string, queueId: string): Promise<void> {
    await this.repo.releaseMicAtomic(channelId, queueId);
    await this.emitQueueUpdate(channelId);
  }

  async sendMessage(
    channelId: string,
    senderId: string,
    userRole: Role,
    content: string,
  ): Promise<CommMessage> {
    const channel = await this.repo.getChannelById(channelId);
    if (!channel || !channel.incident_id) {
      throw new NotFoundException('Channel not found');
    }

    const canComm = await this.repo.canUserCommunicate(
      channel.incident_id,
      senderId,
      userRole,
    );
    if (!canComm) {
      throw new ForbiddenException('You must be en route or on scene to chat.');
    }

    const message = await this.repo.saveMessage(channelId, senderId, content);
    this.events.emit(CommsEvents.MESSAGE_NEW, { channelId, message });
    return message;
  }

  async getMessageHistory(
    channelId: string,
    limit?: number,
  ): Promise<CommMessage[]> {
    return this.repo.getMessageHistory(channelId, limit);
  }

  private async emitQueueUpdate(channelId: string): Promise<void> {
    const queue = await this.repo.getRadioQueue(channelId);
    this.events.emit(CommsEvents.QUEUE_UPDATED, { channelId, queue });
  }
}
