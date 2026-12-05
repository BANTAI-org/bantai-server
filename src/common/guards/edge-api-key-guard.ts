import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { FastifyRequest } from 'fastify';

interface EdgeTokenPayload {
  iss: string;
  iat?: number;
  exp?: number;
}

@Injectable()
export class EdgeApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(EdgeApiKeyGuard.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing Edge Authorization Header');
    }

    const token = authHeader.split(' ')[1];

    // Read the public key and convert the literal '\n' strings to actual newlines
    const publicKey = this.configService
      .getOrThrow<string>('EDGE_PUBLIC_KEY')
      .replace(/\\n/g, '\n');

    try {
      const payload = await this.jwtService.verifyAsync<EdgeTokenPayload>(
        token,
        {
          publicKey,
          algorithms: ['RS256'],
        },
      );

      if (payload.iss !== 'yolo-container') {
        throw new UnauthorizedException('Invalid Token Issuer');
      }

      return true;
    } catch (error) {
      this.logger.error(
        `Edge JWT Verification Failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new UnauthorizedException('Invalid or expired Edge Token');
    }
  }
}
