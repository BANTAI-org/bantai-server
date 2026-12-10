import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  OnGatewayConnection,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { SocialMessageResponseDto } from './dto/social-comms.dto';
import { SocialCommsEvents } from './social-comms-chat.service';
import { SocialCommsChatRepository } from './social-comms-chat.repository'; // <-- IMPORT THIS

const SocialRooms = {
  channel: (id: string) => `social:channel:${id}`,
};

interface SocketData {
  userId?: string;
  channelId?: string;
}

@WebSocketGateway({
  namespace: 'social-comms',
  cors: { origin: process.env.WS_CORS_ORIGIN?.split(',') ?? false },
})
export class SocialCommsGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(SocialCommsGateway.name);

  @WebSocketServer()
  private server!: Namespace;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly repo: SocialCommsChatRepository, // <-- INJECT REPO
  ) {}

  afterInit(server: Namespace): void {
    server.use((socket, next) => {
      void this.handleHandshake(socket, next);
    });
    this.logger.log('Social Comms Gateway initialised');
  }

  handleConnection(socket: Socket): void {
    const data = socket.data as SocketData;
    if (!data.userId || !data.channelId) {
      socket.disconnect(true);
      return;
    }

    void socket.join(SocialRooms.channel(data.channelId));
    this.logger.log(
      `User ${data.userId} joined social lounge socket: ${data.channelId}`,
    );
  }

  @OnEvent(SocialCommsEvents.MESSAGE_NEW)
  handleNewMessage(payload: {
    channelId: string;
    message: SocialMessageResponseDto;
  }): void {
    this.server
      .to(SocialRooms.channel(payload.channelId))
      .emit(SocialCommsEvents.MESSAGE_NEW, payload.message);
  }

  private async handleHandshake(
    socket: Socket,
    next: (err?: Error) => void,
  ): Promise<void> {
    try {
      // 1. Authenticate the JWT
      const userId = await this.authenticate(socket);

      // 2. Validate the channelId
      const channelId = socket.handshake.query.channelId;
      if (typeof channelId !== 'string' || !channelId) {
        throw new Error('channelId query parameter is required');
      }

      // 3. SECURITY CHECK: Verify the user is actually in the DB for this channel
      const isParticipant = await this.repo.isParticipant(channelId, userId);
      if (!isParticipant) {
        throw new Error('User is not a registered participant');
      }

      // 4. Attach validated data to the socket
      (socket.data as SocketData).userId = userId;
      (socket.data as SocketData).channelId = channelId;

      next();
    } catch (error) {
      this.logger.warn(
        `Socket connection rejected: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      next(new Error('unauthorized'));
    }
  }

  private async authenticate(socket: Socket): Promise<string> {
    const auth = socket.handshake.auth as Record<string, unknown>;
    let token = typeof auth.token === 'string' ? auth.token : undefined;

    if (!token && socket.handshake.headers.authorization) {
      const parts = socket.handshake.headers.authorization.split(' ');
      if (parts.length === 2 && parts[0] === 'Bearer') {
        token = parts[1];
      }
    }

    if (!token) throw new Error('missing token');

    const payload = await this.jwt.verifyAsync<JwtPayload>(token, {
      secret: this.config.getOrThrow<string>('JWT_SECRET'),
    });

    return payload.sub;
  }
}
