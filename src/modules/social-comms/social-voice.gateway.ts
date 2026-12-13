import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  IncidentEvents,
  type IncidentCreatedEvent,
} from '../incidents/events/incident-events';
import { Role } from '../../common/enums/role-enum';

const VoiceRooms = {
  geohash: (hash: string) => `social:voice:${hash}`,
};

interface SocketData {
  userId?: string;
  role?: string;
  geohash?: string;
  displayName?: string;
}

@WebSocketGateway({
  namespace: 'social-voice',
  cors: { origin: process.env.WS_CORS_ORIGIN?.split(',') ?? false },
})
export class SocialVoiceGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(SocialVoiceGateway.name);

  @WebSocketServer()
  private server!: Namespace;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  afterInit(server: Namespace): void {
    server.use((socket, next) => {
      void this.handleHandshake(socket, next);
    });
    this.logger.log('Social Voice Gateway initialised');
  }

  handleConnection(socket: Socket): void {
    const data = socket.data as SocketData;
    if (!data.userId || !data.geohash) {
      socket.disconnect(true);
      return;
    }

    const room = VoiceRooms.geohash(data.geohash);
    void socket.join(room);

    // Notify everyone else in the room that someone joined
    socket.to(room).emit('voice.peer_joined', {
      userId: data.userId,
      displayName: data.displayName,
    });

    // Send the current list of users to the newly connected user
    // (Socket.IO maintains this natively in memory for the room)
    const clients = this.server.adapter.rooms.get(room);
    const peerCount = clients ? clients.size : 1;

    socket.emit('voice.room_state', { peerCount });

    this.logger.log(
      `User ${data.userId} joined voice presence for geohash: ${data.geohash}`,
    );
  }

  handleDisconnect(socket: Socket): void {
    const data = socket.data as SocketData;
    if (data.userId && data.geohash) {
      const room = VoiceRooms.geohash(data.geohash);
      socket.to(room).emit('voice.peer_left', {
        userId: data.userId,
      });
      this.logger.log(
        `User ${data.userId} disconnected from voice presence for geohash: ${data.geohash}`,
      );
    }
  }

  /**
   * Force-disconnect every social-voice socket belonging to the victim
   * driver when an incident is created for them.
   *
   * Why this exists (safety-critical):
   *   The Cloudflare meeting is per-geohash, so a victim's CF session
   *   persists even after the incident starts. If the client crashes
   *   mid-switch or fails to call `meeting.leave()`, the victim's mic
   *   stays live in a public operator lounge while they are talking to
   *   responders over OPEN_MIC. Everything the responder says — tactics,
   *   medical, personal details — broadcasts to 100+ strangers.
   *
   *   This handler makes the server the referee. It emits a terminal
   *   `voice.force_closed` frame the client can act on, then
   *   force-disconnects every social-voice socket belonging to that
   *   user. The victim cannot remain in a public voice room once an
   *   incident is attributed to them.
   *
   * What it does NOT do:
   *   - Does not delete the Redis meeting (other drivers stay connected).
   *   - Does not touch the `comm` namespace (that's handled by
   *     `CommsService.handleIncidentStatusChanged`).
   *   - Does not track incident state — only acts on CREATED, which fires
   *     exactly once per incident.
   *
   * The client is expected to respond to `voice.force_closed` by:
   *   1. Calling `meeting.leave()` on the CF SDK to close its RTCPeerConnection
   *   2. Navigating to the incident UI
   *   3. Calling `POST /comms/:incidentId/join` and connecting to the
   *      `comms` namespace
   * If the client fails step 1, the disconnect still tears down the
   * socket — but the CF participant may linger until CF's own idle
   * timeout. That's the last line of defence, not the first.
   */
  @OnEvent(IncidentEvents.CREATED)
  handleIncidentCreated(event: IncidentCreatedEvent): void {
    if (!event.driverId) {
      return;
    }

    if (!this.server) {
      this.logger.warn(
        `Gateway not ready; cannot force-close social-voice for user ${event.driverId}`,
      );
      return;
    }

    let disconnected = 0;
    for (const socket of this.server.sockets.values()) {
      const data = socket.data as SocketData;
      if (data.userId !== event.driverId) continue;

      // Emit first so the client can tear down the CF session gracefully,
      // then disconnect the socket. Socket.IO flushes buffered frames
      // before closing the transport, so the client sees `voice.force_closed`
      // before the disconnect event.
      socket.emit('voice.force_closed', {
        reason: 'incident_started',
        incidentId: event.incidentId,
      });
      socket.disconnect(true);
      disconnected += 1;
    }

    if (disconnected > 0) {
      this.logger.log(
        `Force-closed ${disconnected} social-voice socket(s) for user ${event.driverId} (incident ${event.incidentId})`,
      );
    }
  }

  private async handleHandshake(
    socket: Socket,
    next: (err?: Error) => void,
  ): Promise<void> {
    try {
      // 1. Authenticate
      const payload = await this.authenticate(socket);

      // 2. Only drivers may connect to the social-voice namespace.
      //    Mirrors the controller's `@Roles(Role.DRIVER)` on
      //    `POST /social-comms/voice/join`. Without this, any
      //    authenticated user could observe driver presence
      //    (userId + displayName broadcasts) in any geohash cell.
      if (payload.role !== Role.DRIVER) {
        throw new Error('only drivers can connect to social voice');
      }

      // 3. Validate query params
      const geohash = socket.handshake.query.geohash;
      const displayName = socket.handshake.query.displayName;

      if (typeof geohash !== 'string' || !geohash) {
        throw new Error('geohash query parameter is required');
      }
      if (typeof displayName !== 'string' || !displayName) {
        throw new Error('displayName query parameter is required');
      }

      // 4. Attach to socket
      (socket.data as SocketData).userId = payload.sub;
      (socket.data as SocketData).role = payload.role;
      (socket.data as SocketData).geohash = geohash;
      (socket.data as SocketData).displayName = displayName;

      next();
    } catch (error) {
      this.logger.warn(
        `Voice socket connection rejected: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      next(new Error('unauthorized'));
    }
  }

  private async authenticate(socket: Socket): Promise<JwtPayload> {
    const auth = socket.handshake.auth as Record<string, unknown>;
    let token = typeof auth.token === 'string' ? auth.token : undefined;

    if (!token && socket.handshake.headers.authorization) {
      const parts = socket.handshake.headers.authorization.split(' ');
      if (parts.length === 2 && parts[0] === 'Bearer') {
        token = parts[1];
      }
    }

    if (!token) throw new Error('missing token');

    return this.jwt.verifyAsync<JwtPayload>(token, {
      secret: this.config.getOrThrow<string>('JWT_SECRET'),
    });
  }
}
