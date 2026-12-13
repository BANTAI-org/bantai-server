import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { queryRows } from '../../common/utils/cursor-pagination-helper.util';
import {
  SocialChannelResponseDto,
  SocialMessageResponseDto,
} from './dto/social-comms.dto';

interface SocialMessageRow {
  id: string;
  channel_id: string;
  sender_id: string;
  f_name: string;
  l_name: string;
  avatar_url: string | null;
  content: string;
  type: string;
  created_at: Date;
}

@Injectable()
export class SocialCommsChatRepository {
  constructor(private readonly db: DatabaseService) {}

  private mapToResponse(row: SocialMessageRow): SocialMessageResponseDto {
    return {
      id: row.id,
      channel_id: row.channel_id,
      sender_id: row.sender_id,
      sender_name: `${row.f_name} ${row.l_name}`,
      sender_avatar_url: row.avatar_url,
      content: row.content,
      type: row.type,
      created_at: row.created_at.toISOString(),
    };
  }

  async getDriverOperator(driverId: string): Promise<string | null> {
    const [row] = await queryRows<{ service_provider: string }>(
      this.db,
      `SELECT service_provider FROM d_profile WHERE user_id = $1::uuid LIMIT 1`,
      [driverId],
    );
    return row?.service_provider ?? null;
  }

  async findOperatorLounge(
    operatorName: string,
  ): Promise<SocialChannelResponseDto | null> {
    const [row] = await queryRows<SocialChannelResponseDto>(
      this.db,
      `SELECT id, name, operator_name, false AS is_joined 
         FROM social_channel 
        WHERE type = 'operator' AND operator_name = $1 LIMIT 1`,
      [operatorName],
    );
    return row || null;
  }

  async findChannelById(
    channelId: string,
  ): Promise<SocialChannelResponseDto | null> {
    const [row] = await queryRows<SocialChannelResponseDto>(
      this.db,
      `SELECT id, name, operator_name, false AS is_joined 
         FROM social_channel 
        WHERE id = $1::uuid LIMIT 1`,
      [channelId],
    );
    return row || null;
  }

  async isParticipant(channelId: string, userId: string): Promise<boolean> {
    const [row] = await queryRows<{ exists: boolean }>(
      this.db,
      `SELECT EXISTS(
         SELECT 1 FROM social_participant 
         WHERE channel_id = $1::uuid AND user_id = $2::uuid AND left_at IS NULL
       ) AS exists`,
      [channelId, userId],
    );
    return row?.exists ?? false;
  }

  async joinChannel(channelId: string, userId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO social_participant (channel_id, user_id)
       VALUES ($1::uuid, $2::uuid)
       ON CONFLICT (channel_id, user_id) 
       DO UPDATE SET left_at = NULL, joined_at = now()`,
      [channelId, userId],
    );
  }

  /**
   * Soft-deletes the participant row so the socket handshake rejects any
   * reconnect attempt via `isParticipant()`.
   *
   * Scoped to `left_at IS NULL` so a duplicate leave (or a leave after the
   * user was already removed by some other path) does not overwrite the
   * original leave timestamp.
   *
   * Matches the incident comms semantics: `CommsRepository.removeParticipant`
   * uses the same `left_at IS NULL` guard, so both sides behave identically
   * when a driver moves between a social lounge and an incident channel.
   */
  async removeParticipant(channelId: string, userId: string): Promise<void> {
    await this.db.query(
      `UPDATE social_participant SET left_at = now()
        WHERE channel_id = $1::uuid AND user_id = $2::uuid AND left_at IS NULL`,
      [channelId, userId],
    );
  }

  async saveMessage(
    channelId: string,
    senderId: string,
    content: string,
  ): Promise<SocialMessageResponseDto> {
    const [row] = await queryRows<SocialMessageRow>(
      this.db,
      `WITH inserted AS (
         INSERT INTO social_message (channel_id, sender_id, content, type)
         VALUES ($1::uuid, $2::uuid, $3, 'text')
         RETURNING id, channel_id, sender_id, content, type, created_at
       )
       SELECT 
         m.id, m.channel_id, m.sender_id, 
         u.f_name, u.l_name, u.avatar_url, 
         m.content, m.type, m.created_at
       FROM inserted m
       JOIN user_account u ON u.id = m.sender_id`,
      [channelId, senderId, content],
    );
    return this.mapToResponse(row);
  }

  async getMessageHistory(
    channelId: string,
    limit: number = 50,
  ): Promise<SocialMessageResponseDto[]> {
    const rows = await queryRows<SocialMessageRow>(
      this.db,
      `SELECT 
         m.id, m.channel_id, m.sender_id, 
         u.f_name, u.l_name, u.avatar_url, 
         m.content, m.type, m.created_at 
       FROM social_message m
       JOIN user_account u ON u.id = m.sender_id
       WHERE m.channel_id = $1::uuid 
       ORDER BY m.created_at DESC LIMIT $2`,
      [channelId, limit],
    );
    return rows.map((row) => this.mapToResponse(row));
  }
}
