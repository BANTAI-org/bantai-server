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

const SocialRooms = {
  channel: (id: string) => `social:channel:${id}`,
};

interface SocketData {
  userId?: string;
  channelId?: string;
}

@WebSocketGateway({
  namespace: 'social-comms', // Completely isolated from 'comms'
  cors: { origin: process.env.WS_CORS_ORIGIN?.split(',') ?? false },
})
export class SocialCommsGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly logger = new Logger(SocialCommsGateway.name);

  @WebSocketServer()
  private server!: Namespace;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  afterInit(server: Namespace): void {
    // Authenticate the connection during the handshake
    server.use((socket, next) => {
      this.authenticate(socket)
        .then((userId) => {
          const channelId = socket.handshake.query.channelId;

          if (typeof channelId !== 'string' || !channelId) {
            return next(new Error('channelId query parameter is required'));
          }

          (socket.data as SocketData).userId = userId;
          (socket.data as SocketData).channelId = channelId;
          next();
        })
        .catch(() => next(new Error('unauthorized')));
    });
    this.logger.log('Social Comms Gateway initialised');
  }

  handleConnection(socket: Socket): void {
    const data = socket.data as SocketData;
    if (!data.userId || !data.channelId) {
      socket.disconnect(true);
      return;
    }

    // Join the isolated room for this specific operator lounge
    void socket.join(SocialRooms.channel(data.channelId));
    this.logger.log(
      `User ${data.userId} joined social lounge socket: ${data.channelId}`,
    );
  }

  /**
   * Listens to the event emitted by the Service and broadcasts it to the room.
   */
  @OnEvent(SocialCommsEvents.MESSAGE_NEW)
  handleNewMessage(payload: {
    channelId: string;
    message: SocialMessageResponseDto;
  }): void {
    this.server
      .to(SocialRooms.channel(payload.channelId))
      .emit(SocialCommsEvents.MESSAGE_NEW, payload.message);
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
