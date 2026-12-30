import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { Role } from '../../common/enums/role-enum';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  type IncidentCreatedEvent,
  type IncidentEscalatedEvent,
  IncidentEvents,
  type IncidentPeerRespondedEvent,
  type IncidentPeerStandDownEvent,
  type IncidentStatusChangedEvent,
  type IncidentThreatLevelChangedEvent,
  type IncidentTrackingUpdatedEvent,
  type IncidentVerifiedEvent,
  ReportEvents,
  type ReportStatusChangedEvent,
  Rooms,
} from './events/incident-events';
import { IncidentRepository } from './incidents.repository';
import type { DriverBrief } from './interfaces/driver-brief.interface';
import {
  canSeeDriverDetails,
  toIdentificationBrief,
} from './utils/driver-brief-masking.util';
import type { NearbyUser } from '../redis/redis.service';
import type { WaveIssuedPayload } from '../wave-dispatch/wave-dispatch.service';
export interface SocketUser {
  id: string;
  role: Role;
  commandCenterId: string | null;
  expiresAt: number | null;
}

interface IncidentAudience {
  incidentId: string;
  driverId: string | null;
  claimedById: string | null;
}

/** The parts of an incident event that decide who sees the driver. */
interface DriverPayload {
  incidentId: string;
  driverId: string | null;
  driver: DriverBrief;
  claimants?: { user_id: string }[];
  peers?: { user_id: string }[];
}

const MAX_TIMER_MS = 2_147_483_647;

@WebSocketGateway({
  namespace: 'incidents',
  cors: { origin: process.env.WS_CORS_ORIGIN?.split(',') ?? false },
})
export class IncidentGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(IncidentGateway.name);

  @WebSocketServer()
  private server!: Namespace;

  /** Keeps masked sends for one incident in the order they were emitted. */
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly incidents: IncidentRepository,
  ) {}

  afterInit(server: Namespace): void {
    server.use((socket, next) => {
      this.authenticate(socket)
        .then((user) => {
          (socket.data as { user?: SocketUser }).user = user;
          next();
        })
        .catch(() => next(new Error('unauthorized')));
    });
    this.logger.log('Incident gateway initialised');
  }

  handleConnection(socket: Socket): void {
    const user = (socket.data as { user?: SocketUser }).user;
    if (!user) {
      socket.disconnect(true);
      return;
    }
    const rooms = [Rooms.user(user.id), Rooms.role(user.role)];
    if (user.commandCenterId)
      rooms.push(Rooms.commandCenter(user.commandCenterId));
    void socket.join(rooms);
    void this.rejoinIncidentRooms(socket, user);

    if (user.expiresAt !== null) {
      const remainingMs = Math.max(0, user.expiresAt * 1000 - Date.now());
      const timer = setTimeout(
        () => socket.disconnect(true),
        Math.min(remainingMs, MAX_TIMER_MS),
      );
      socket.once('disconnect', () => clearTimeout(timer));
    }
  }

  @OnEvent(IncidentEvents.CREATED)
  onIncidentCreated(event: IncidentCreatedEvent): void {
    const rooms = [Rooms.role('super')];
    if (event.driverId) rooms.push(Rooms.user(event.driverId));
    this.emit(rooms, IncidentEvents.CREATED, event);

    if (event.driverId) {
      void this.server
        .in(Rooms.user(event.driverId))
        .socketsJoin(Rooms.incident(event.incidentId));
    }
  }

  @OnEvent(IncidentEvents.STATUS_CHANGED)
  onStatusChanged(event: IncidentStatusChangedEvent): void {
    // Every claimant joins, not just the lead, so they all get later
    // incident events and tracking updates.
    for (const claimant of event.claimants ?? []) {
      this.server
        .in(Rooms.user(claimant.user_id))
        .socketsJoin(Rooms.incident(event.incidentId));
    }
    this.emit(this.audience(event), IncidentEvents.STATUS_CHANGED, event);
  }

  @OnEvent(IncidentEvents.THREAT_LEVEL_CHANGED)
  onThreatLevelChanged(event: IncidentThreatLevelChangedEvent): void {
    this.emit(this.audience(event), IncidentEvents.THREAT_LEVEL_CHANGED, event);
  }

  @OnEvent(IncidentEvents.VERIFIED)
  onVerified(event: IncidentVerifiedEvent): void {
    this.emit(this.audience(event), IncidentEvents.VERIFIED, event);
  }

  @OnEvent(IncidentEvents.ESCALATED)
  onEscalated(event: IncidentEscalatedEvent): void {
    const center = Rooms.commandCenter(event.commandCenterId);
    this.server.in(center).socketsJoin(Rooms.incident(event.incidentId));
    this.emit(
      [...this.audience(event), center],
      IncidentEvents.ESCALATED,
      event,
    );
  }

  @OnEvent(IncidentEvents.PEER_RESPONDED)
  onPeerResponded(event: IncidentPeerRespondedEvent): void {
    const rooms = [Rooms.role('super')];
    if (event.driverId) rooms.push(Rooms.user(event.driverId));
    if (event.claimedById) rooms.push(Rooms.user(event.claimedById));
    this.emit(rooms, IncidentEvents.PEER_RESPONDED, event);
  }

  @OnEvent(IncidentEvents.PEER_STAND_DOWN)
  onPeerStandDown(event: IncidentPeerStandDownEvent): void {
    this.emit(
      [Rooms.user(event.peerDriverId)],
      IncidentEvents.PEER_STAND_DOWN,
      event,
    );
  }

  @OnEvent(IncidentEvents.TRACKING_UPDATED)
  onTrackingUpdated(event: IncidentTrackingUpdatedEvent): void {
    this.emit(
      [Rooms.incident(event.incidentId)],
      IncidentEvents.TRACKING_UPDATED,
      event,
    );
  }

  @OnEvent('peer.notified')
  onPeerNotified(event: {
    incidentId: string;
    nearbyDrivers: NearbyUser[];
    incident: IncidentCreatedEvent; // 🚨 Added this to pass the rich data
  }): void {
    for (const driver of event.nearbyDrivers) {
      this.emit([Rooms.user(driver.user_id)], 'incident.peer_nearby', {
        ...event.incident,
        distanceMeters: driver.distance_meters,
      });

      void this.server
        .in(Rooms.user(driver.user_id))
        .socketsJoin(Rooms.incident(event.incidentId));
    }
  }

  @OnEvent('wave.issued')
  onWaveIssued(event: WaveIssuedPayload): void {
    for (const responder of event.responders) {
      this.emit([Rooms.user(responder.user_id)], 'incident.wave_offer', {
        incidentId: event.incidentId,
        waveId: event.waveId,
        waveNumber: event.waveNumber,
        distanceMeters: responder.distance_meters,
        message: `Emergency nearby (${Math.round(responder.distance_meters)}m). Tap to view.`,
      });
    }
  }

  @OnEvent(ReportEvents.STATUS_CHANGED)
  onReportStatusChanged(event: ReportStatusChangedEvent): void {
    const rooms = [
      Rooms.role('super'),
      Rooms.commandCenter(event.commandCenterId),
    ];
    if (event.assignedReporterId)
      rooms.push(Rooms.user(event.assignedReporterId));
    this.emit(rooms, ReportEvents.STATUS_CHANGED, event);
  }

  private async rejoinIncidentRooms(
    socket: Socket,
    user: SocketUser,
  ): Promise<void> {
    try {
      const incidentIds = await this.incidents.findActiveIncidentIdsForUser(
        user.id,
        user.role === Role.ADMIN ? user.commandCenterId : null,
      );
      if (socket.disconnected || incidentIds.length === 0) return;
      await socket.join(incidentIds.map((id) => Rooms.incident(id)));
    } catch (error) {
      this.logger.error(
        `Could not rejoin incident rooms for user ${user.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private audience(event: IncidentAudience): string[] {
    const rooms = [Rooms.role('super'), Rooms.incident(event.incidentId)];
    if (event.driverId) rooms.push(Rooms.user(event.driverId));
    if (event.claimedById) rooms.push(Rooms.user(event.claimedById));
    return rooms;
  }

  /**
   * Every event goes through here. A payload carrying a driver brief is sent
   * socket by socket, so each recipient gets only what they may see.
   */
  private emit(rooms: string[], name: string, payload: unknown): void {
    const unique = [...new Set(rooms)];
    if (!(payload as Partial<DriverPayload>).driver) {
      this.server.to(unique).emit(name, payload);
      return;
    }

    const event = payload as DriverPayload;
    const id = event.incidentId;
    const next = (this.pending.get(id) ?? Promise.resolve())
      .then(() => this.emitMasked(unique, name, event))
      .catch((error: unknown) => {
        this.logger.error(
          `Could not send ${name} for incident ${id}`,
          error instanceof Error ? error.stack : String(error),
        );
      })
      .finally(() => {
        if (this.pending.get(id) === next) this.pending.delete(id);
      });
    this.pending.set(id, next);
  }

  private async emitMasked(
    rooms: string[],
    name: string,
    payload: DriverPayload,
  ): Promise<void> {
    // Fail closed: if the preference can't be read, nobody but the driver
    // gets personal details.
    let policy = {
      audiences: [] as string[],
      adminCenterIds: [] as string[],
    };
    try {
      policy = await this.incidents.findDriverViewPolicy(payload.incidentId);
    } catch (error) {
      this.logger.error(
        `Could not read the sharing preference for ${payload.incidentId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }

    const claimants = new Set((payload.claimants ?? []).map((c) => c.user_id));
    const peers = new Set((payload.peers ?? []).map((p) => p.user_id));
    const masked = {
      ...payload,
      driver: toIdentificationBrief(payload.driver),
    };

    const sockets = await this.server.in(rooms).fetchSockets();
    for (const socket of sockets) {
      const user = (socket.data as { user?: SocketUser }).user;
      if (!user) continue;
      const allowed = canSeeDriverDetails(policy.audiences, {
        isSelf: user.id === payload.driverId,
        isClaimant: user.role === Role.RESPONDER && claimants.has(user.id),
        isAdmin:
          user.role === Role.SUPER ||
          (user.role === Role.ADMIN &&
            user.commandCenterId !== null &&
            policy.adminCenterIds.includes(user.commandCenterId)),
        isRespondingPeer: user.role === Role.DRIVER && peers.has(user.id),
      });
      socket.emit(name, allowed ? payload : masked);
    }
  }

  private async authenticate(socket: Socket): Promise<SocketUser> {
    const token = this.extractToken(socket);
    if (!token) throw new Error('missing token');

    const payload = await this.jwt.verifyAsync<JwtPayload & { exp?: number }>(
      token,
      {
        secret: this.config.getOrThrow<string>('JWT_SECRET'),
      },
    );
    if (typeof payload.sub !== 'string' || !payload.role) {
      throw new Error('not an access token');
    }

    return {
      id: payload.sub,
      role: payload.role,
      commandCenterId: payload.command_center_id ?? null,
      expiresAt: typeof payload.exp === 'number' ? payload.exp : null,
    };
  }

  private extractToken(socket: Socket): string | null {
    const fromAuth = (socket.handshake.auth as { token?: unknown }).token;
    if (typeof fromAuth === 'string' && fromAuth !== '') return fromAuth;

    const header = socket.handshake.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      return header.slice('Bearer '.length);
    }
    return null;
  }
}
