import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { ProfileChangeDiff } from './types/profile-change-diff.type';
import { ProfileChangeStatus } from './types/profile-change-status.type';
import { ProfileChangeRequestEntity } from './interfaces/profile-change-request-entity.interface';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;

@Injectable()
export class ProfileChangeRequestRepository {
  private readonly SELECT_PROJECTION = `
    r.id,
    r.responder_id AS "responderId",
    r.command_center_id AS "commandCenterId",
    r.changes,
    r.reason,
    r.status,
    r.submitted_at AS "submittedAt",
    r.reviewed_by_id AS "reviewedById",
    r.reviewed_at AS "reviewedAt",
    r.reviewer_notes AS "reviewerNotes",
    u.f_name AS "responderFirstName",
    u.l_name AS "responderLastName",
    u.m_name AS "responderMiddleName",
    u.email AS "responderEmail",
    u.m_number AS "responderMobileNumber",
    u.avatar_url AS "responderAvatarUrl",
    rp.agency AS "responderAgency",
    rp.call_sign AS "responderCallSign",
    rp.rank AS "responderRank",
    rp.unit AS "responderUnit",
    rev.f_name AS "reviewerFirstName",
    rev.l_name AS "reviewerLastName"
  `;

  private readonly JOINS = `
    LEFT JOIN user_account u   ON u.id   = r.responder_id
    LEFT JOIN r_profile rp     ON rp.user_id = r.responder_id
    LEFT JOIN user_account rev ON rev.id = r.reviewed_by_id
  `;

  constructor(private readonly db: DatabaseService) {}

  async getResponderCommandCenter(responderId: string): Promise<string | null> {
    const result = await this.db.query<{ command_center_id: string | null }>(
      `
      SELECT command_center_id
      FROM user_account
      WHERE id = $1
        AND role = 'responder'
        AND account_status = 'active'
        AND deleted_at IS NULL
      `,
      [responderId],
    );
    return result.rows[0]?.command_center_id ?? null;
  }

  async getCommandCenterIdOnId(id: string): Promise<string | undefined> {
    const result = await this.db.query<{ id: string }>(
      'SELECT id FROM command_center WHERE id = $1',
      [id],
    );
    return result.rows[0]?.id;
  }

  async createRequest(input: {
    responderId: string;
    commandCenterId: string;
    changes: ProfileChangeDiff;
    reason: string | null;
  }): Promise<ProfileChangeRequestEntity> {
    const sql = `
      WITH inserted AS (
        INSERT INTO responder_profile_change_request (
          responder_id, command_center_id, changes, reason
        )
        VALUES ($1, $2, $3::jsonb, $4)
        RETURNING *
      )
      SELECT ${this.SELECT_PROJECTION}
      FROM inserted r
      ${this.JOINS};
    `;

    try {
      const result = await this.db.query<ProfileChangeRequestEntity>(sql, [
        input.responderId,
        input.commandCenterId,
        JSON.stringify(input.changes),
        input.reason,
      ]);
      return result.rows[0];
    } catch (err: unknown) {
      // Safely check for Postgres unique_violation (23505)
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        err.code === '23505'
      ) {
        throw new BadRequestException(
          'You already have a pending profile change request.',
        );
      }
      throw err;
    }
  }

  async findById(id: string): Promise<ProfileChangeRequestEntity | null> {
    const sql = `
      SELECT ${this.SELECT_PROJECTION}
      FROM responder_profile_change_request r
      ${this.JOINS}
      WHERE r.id = $1;
    `;
    const result = await this.db.query<ProfileChangeRequestEntity>(sql, [id]);
    return result.rows[0] ?? null;
  }

  async findPendingByResponder(
    responderId: string,
  ): Promise<ProfileChangeRequestEntity | null> {
    const sql = `
      SELECT ${this.SELECT_PROJECTION}
      FROM responder_profile_change_request r
      ${this.JOINS}
      WHERE r.responder_id = $1 AND r.status = 'pending'
      LIMIT 1;
    `;
    const result = await this.db.query<ProfileChangeRequestEntity>(sql, [
      responderId,
    ]);
    return result.rows[0] ?? null;
  }

  async list(params: {
    responderId?: string;
    commandCenterId?: string;
    status?: ProfileChangeStatus;
    limit?: number;
    cursor?: string;
  }): Promise<{
    data: ProfileChangeRequestEntity[];
    nextCursor: string | null;
  }> {
    const limit = Math.min(
      Math.max(params.limit ?? DEFAULT_LIMIT, 1),
      MAX_LIMIT,
    );
    const values: unknown[] = [];
    let idx = 1;
    const clauses: string[] = [];

    if (params.responderId) {
      clauses.push(`r.responder_id = $${idx++}`);
      values.push(params.responderId);
    } else if (params.commandCenterId) {
      clauses.push(`r.command_center_id = $${idx++}`);
      values.push(params.commandCenterId);
    } else {
      throw new Error(
        'Repository.list requires responderId or commandCenterId',
      );
    }

    if (params.status) {
      clauses.push(`r.status = $${idx++}::profile_change_status`);
      values.push(params.status);
    }

    if (params.cursor) {
      try {
        const decoded = Buffer.from(params.cursor, 'base64').toString('utf-8');
        const parsed = JSON.parse(decoded) as {
          submittedAt?: string;
          id?: string;
        };

        if (!parsed.submittedAt || !parsed.id) {
          throw new Error('Missing cursor fields');
        }

        clauses.push(
          `(r.submitted_at, r.id) < ($${idx++}::timestamptz, $${idx++}::uuid)`,
        );
        values.push(parsed.submittedAt, parsed.id);
      } catch {
        throw new BadRequestException('Malformed cursor token');
      }
    }

    values.push(limit);
    const limitIdx = idx;

    const sql = `
      SELECT ${this.SELECT_PROJECTION}
      FROM responder_profile_change_request r
      ${this.JOINS}
      WHERE ${clauses.join(' AND ')}
      ORDER BY r.submitted_at DESC, r.id DESC
      LIMIT $${limitIdx};
    `;

    const result = await this.db.query<ProfileChangeRequestEntity>(sql, values);
    const rows = result.rows;

    let nextCursor: string | null = null;
    if (rows.length === limit) {
      const last = rows[rows.length - 1];
      const cursor = {
        submittedAt:
          last.submittedAt instanceof Date
            ? last.submittedAt.toISOString()
            : String(last.submittedAt),
        id: last.id,
      };
      nextCursor = Buffer.from(JSON.stringify(cursor)).toString('base64');
    }

    return { data: rows, nextCursor };
  }

  async updateStatus(input: {
    id: string;
    status: 'approved' | 'rejected' | 'cancelled';
    reviewedById: string | null;
    reviewerNotes: string | null;
  }): Promise<ProfileChangeRequestEntity | null> {
    const sql = `
      WITH updated AS (
        UPDATE responder_profile_change_request
        SET status = $2::profile_change_status,
            reviewed_by_id = $3,
            reviewed_at = CASE WHEN $2 = 'cancelled' THEN NULL ELSE now() END,
            reviewer_notes = $4
        WHERE id = $1 AND status = 'pending'
        RETURNING *
      )
      SELECT ${this.SELECT_PROJECTION}
      FROM updated r
      ${this.JOINS};
    `;

    const result = await this.db.query<ProfileChangeRequestEntity>(sql, [
      input.id,
      input.status,
      input.reviewedById,
      input.reviewerNotes,
    ]);
    return result.rows[0] ?? null;
  }
}
