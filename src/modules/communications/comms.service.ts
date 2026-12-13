import {
  Injectable,
  NotFoundException,
  ForbiddenException,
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
} from './dto/comms.dto';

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
      // 1. Create in Postgres
      const channelId = await this.repo.createIncidentChannel(
        event.incidentId,
        channelName,
      );
      this.logger.log(
        `[Comms] Postgres channel created successfully: ${channelId}`,
      );

      // 2. Auto-join the victim to the roster immediately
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

      // 3. Create in Cloudflare
      this.logger.log(
        `[Comms] Requesting Cloudflare RealtimeKit meeting for: ${channelName}`,
      );
      const cfMeetingId = await this.realtimeKit.createMeeting(channelName);
      this.logger.log(
        `[Comms] Cloudflare meeting created successfully: ${cfMeetingId}`,
      );

      // 4. Save the CF ID to Postgres
      await this.repo.updateCfMeetingId(channelId, cfMeetingId);
      this.logger.log(
        `[Comms] Saved Cloudflare ID to Postgres for channel: ${channelId}`,
      );
    } catch (error) {
      // Catch the error so it doesn't crash the event emitter
      this.logger.error(
        `[Comms] CRITICAL: Failed to initialize voice channel for incident ${event.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
      // We do NOT throw here. The incident was already created successfully in the DB.
    }
  }

  /**
   * Closes the comms channel when its incident reaches a terminal state.
   *
   * Important: the DB trigger `trg_close_comm_channel` (migration 016_fix)
   * runs INSIDE the same transaction that flips the incident to RESOLVED /
   * CANCELLED, so by the time this handler runs, `comm_channel.status` is
   * already `'archived'`. That is why we use
   * `findChannelByIncidentIncludingArchived` here — filtering on
   * `status = 'active'` would return `null` and skip the cleanup.
   *
   * The whole handler is idempotent:
   *   - `cancelPendingMicRequests` only matches rows that are still
   *     `requested` / `speaking` — no-op if the queue is already cleared.
   *   - `markAllParticipantsLeft` only touches rows where `left_at IS NULL`.
   *   - The gateway's `handleChannelClosed` is safe to fire against an
   *     empty room — `disconnectSockets` on zero sockets does nothing.
   *
   * So even if this handler runs twice (duplicate STATUS_CHANGED, retry,
   * reconciliation job), each side-effect collapses to a no-op.
   */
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

      // Order matters: cancel the queue BEFORE removing participants, so a
      // stale "speaking" row never wins a race against the socket
      // disconnect below. Then mark everyone left so `isParticipant()`
      // rejects any reconnect attempt.
      await this.repo.cancelPendingMicRequests(channel.id);
      const affectedUserIds = await this.repo.markAllParticipantsLeft(
        channel.id,
      );

      // Emit unconditionally — even if affectedUserIds is empty, clients
      // still connected to the room need the frame to tear down their
      // WebRTC session, and the gateway handler will force-disconnect them.
      // Emitting on an already-empty room is harmless.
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
      // Never let the incident pipeline fail because comms cleanup failed.
      // The DB trigger already archived the channel; everything below is
      // best-effort follow-through.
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

  /**
   * Enter the channel's listening surface.
   *
   * Entry (`canUserJoinChannel`) is deliberately broader than talking
   * (`canUserCommunicate`). The design is that a peer who has only been
   * *notified* (or acknowledged) may join, listen, and read chat history
   * before deciding whether to go en_route. Only when they flip to
   * en_route can they request PTT or send chat — that's enforced later
   * inside requestMic / sendMessage.
   *
   * ADMIN additionally requires the incident's claimant or escalation to
   * belong to the same command center. SUPER has no such gate (break-glass
   * role). Victim and RESPONDER are admitted by `canUserJoinChannel`.
   */
  async joinChannel(
    incidentId: string,
    userId: string,
    userRole: Role,
    displayName: string,
  ): Promise<{ channelId: string; authToken: string }> {
    const channel = await this.repo.findChannelByIncident(incidentId);
    if (!channel) {
      throw new NotFoundException('No active comms channel for this incident');
    }

    // Generic entry gate: victim, staff, or a peer with a live
    // peer_response row (notified/acknowledged/en_route/on_scene).
    // Strangers and stood_down peers are rejected here.
    const canJoin = await this.repo.canUserJoinChannel(
      incidentId,
      userId,
      userRole,
    );
    if (!canJoin) {
      throw new ForbiddenException(
        'You are not authorized to join this incident comms channel.',
      );
    }

    // ADMIN additionally scoped to the CC that owns the incident.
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

    // Safe to call even if they were already auto-added (uses ON CONFLICT DO UPDATE)
    await this.repo.addParticipant(channel.id, userId, commsRole);

    if (!channel.cf_meeting_id) {
      throw new NotFoundException('Voice channel not initialized');
    }

    const authToken = await this.realtimeKit.generateParticipantToken(
      channel.cf_meeting_id,
      userId,
      displayName,
    );

    return { channelId: channel.id, authToken };
  }

  /**
   * Explicit "leave channel" flow. Idempotent — calling it when the user
   * is not a participant is a no-op. Called from `POST /comms/:id/leave`.
   *
   * Mic cleanup rules:
   *   - If the user is currently `speaking`, call `releaseMicAtomic` so the
   *     next in line is promoted (same as tapping "release mic").
   *   - Then call `cancelPendingMicRequests(channelId, userId)` to clean up
   *     any additional stacked requests the user may have.
   *   - If the user has no mic rows, no queue event is emitted.
   */
  async leaveChannel(channelId: string, userId: string): Promise<void> {
    const channel = await this.repo.getChannelById(channelId);
    if (!channel) {
      throw new NotFoundException('Channel not found');
    }

    const isMember = await this.repo.isParticipant(channelId, userId);
    if (!isMember) {
      // Already left, or never joined. Either way the user's intent (not be
      // in the channel) is satisfied.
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
      // Always clean up any other open rows this user may have accumulated.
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

  /**
   * Requests the microphone. Two modes:
   *   - PTT: push-to-talk. Everyone admitted to the channel may use it
   *     (subject to `canUserCommunicate` — peers must be en_route/on_scene).
   *   - OPEN_MIC: hands-free. Reserved for the victim driver and for
   *     responders / admins / super users. Peer drivers are PTT-only —
   *     they cannot request OPEN_MIC.
   *
   * Priority ladder:
   *   - victim                → 200
   *   - responder/admin/super → 100
   *   - peer                  → 10
   * Priority determines pre-emption order in the queue view (higher wins;
   * ties broken by requested_at ASC). PTT and OPEN_MIC share the same
   * ladder — the mode only affects whether the request is allowed at all,
   * not where it sits in the queue.
   */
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

    // Design: victim driver is always OPEN_MIC (regardless of threat
    // category), responders/admins/super are OPEN_MIC, peer drivers are
    // PTT-only. `canUserCommunicate` above already restricts peers to
    // en_route/on_scene, so the only callers that fail this gate are
    // peers attempting OPEN_MIC — which is exactly the intent.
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
