import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppModule } from '../../../src/app.module';
import { AuditLogsService } from '../../../src/modules/audit-logs/audit-logs.service';
import { DatabaseService } from '../../../src/database/database.service';
import { Role } from '../../../src/common/enums/role-enum';
import { AuthenticatedUser } from '../../../src/common/interfaces/authenticated-user.interface';
import { AuditAction } from '../../../src/modules/audit-logs/enums/audit-action.enum';

describe('AuditLogsService (Integration)', () => {
  let moduleRef: TestingModule;
  let auditLogsService: AuditLogsService;
  let db: DatabaseService;
  let configService: ConfigService;

  const createdUserIds: string[] = [];
  const createdCommandCenterIds: string[] = [];
  const createdAuditLogIds: string[] = [];

  // ---------------------------------------------------------
  // Seed Helpers
  // ---------------------------------------------------------
  async function seedCommandCenter(name: string): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO command_center (name, type, branch, location)
       VALUES (
         $1,
         (enum_range(NULL::cc_type))[1],
         'Test Branch',
         ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography
       )
       RETURNING id`,
      [name],
    );
    createdCommandCenterIds.push(rows[0].id);
    return rows[0].id;
  }

  async function seedUser(
    role: Role,
    commandCenterId: string | null = null,
  ): Promise<string> {
    const email = `it-audit-${randomUUID()}@example.com`;
    // chck_auth_requirements (migration 013): an 'active' admin/super MUST
    // have a password_hash. Drivers can have null.
    const passwordHash = role === Role.DRIVER ? null : 'dummy-bcrypt-hash';

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, role, account_status, command_center_id, password_hash)
       VALUES ('Audit', 'Tester', $1, $2, 'active', $3, $4)
       RETURNING id`,
      [email, role, commandCenterId, passwordHash],
    );
    createdUserIds.push(rows[0].id);
    return rows[0].id;
  }

  async function seedAuditLog(
    commandCenterId: string,
    actorId: string | null,
    action: AuditAction,
    targetEntity: string,
    createdAt: Date = new Date(),
  ): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO system_audit_log
         (command_center_id, actor_id, action, target_entity, target_id, created_at)
       VALUES ($1, $2, $3, $4, gen_random_uuid(), $5)
       RETURNING id`,
      [commandCenterId, actorId, action, targetEntity, createdAt],
    );
    createdAuditLogIds.push(rows[0].id);
    return rows[0].id;
  }

  // ---------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------
  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    auditLogsService = moduleRef.get(AuditLogsService);
    db = moduleRef.get(DatabaseService);
    configService = moduleRef.get(ConfigService);

    // Safety: refuse to run against non-test DB
    const dbName = configService.getOrThrow<string>('DB_DATABASE');
    if (!dbName.endsWith('_test')) {
      throw new Error(`Refusing to run integration tests against "${dbName}"`);
    }
  });

  afterEach(async () => {
    // Order matters due to FK constraints
    if (createdAuditLogIds.length > 0) {
      await db.query(
        `DELETE FROM system_audit_log WHERE id = ANY($1::uuid[])`,
        [createdAuditLogIds],
      );
      createdAuditLogIds.length = 0;
    }

    if (createdUserIds.length > 0) {
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      createdUserIds.length = 0;
    }

    if (createdCommandCenterIds.length > 0) {
      await db.query(`DELETE FROM command_center WHERE id = ANY($1::uuid[])`, [
        createdCommandCenterIds,
      ]);
      createdCommandCenterIds.length = 0;
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  // ---------------------------------------------------------
  // Tests
  // ---------------------------------------------------------
  describe('Scoping & Authorization', () => {
    let cc1: string;
    let cc2: string;
    let adminUser: AuthenticatedUser;
    let superUser: AuthenticatedUser;

    beforeEach(async () => {
      cc1 = await seedCommandCenter(`CC One ${randomUUID()}`);
      cc2 = await seedCommandCenter(`CC Two ${randomUUID()}`);

      const adminId = await seedUser(Role.ADMIN, cc1);
      const superId = await seedUser(Role.SUPER);

      adminUser = { sub: adminId, role: Role.ADMIN, command_center_id: cc1 };
      superUser = { sub: superId, role: Role.SUPER };

      // Seed one log in each CC
      await seedAuditLog(cc1, adminId, AuditAction.AUTH_LOGIN, 'user_account');
      await seedAuditLog(cc2, null, AuditAction.AUTH_LOGIN, 'user_account');
    });

    it('Admin can query their own CC', async () => {
      const result = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: cc1,
      });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].commandCenterId).toBe(cc1);
    });

    it('Admin is forbidden from querying another CC', async () => {
      await expect(
        auditLogsService.getAllAuditLogs(adminUser, {
          commandCenterId: cc2,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('Admin falls back to JWT scoping if param is omitted', async () => {
      const result = await auditLogsService.getAllAuditLogs(adminUser, {});
      expect(result.data).toHaveLength(1);
      expect(result.data[0].commandCenterId).toBe(cc1);
    });

    it('Super Admin can query any valid CC', async () => {
      const result = await auditLogsService.getAllAuditLogs(superUser, {
        commandCenterId: cc2,
      });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].commandCenterId).toBe(cc2);
    });

    it('Super Admin receives 400 if commandCenterId is missing', async () => {
      await expect(
        auditLogsService.getAllAuditLogs(superUser, {}),
      ).rejects.toThrow(BadRequestException);
    });

    it('Super Admin receives 404 for a non-existent CC', async () => {
      await expect(
        auditLogsService.getAllAuditLogs(superUser, {
          commandCenterId: randomUUID(),
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('Filtering', () => {
    let ccId: string;
    let adminId: string;
    let adminUser: AuthenticatedUser;

    beforeEach(async () => {
      ccId = await seedCommandCenter(`Filter CC ${randomUUID()}`);
      adminId = await seedUser(Role.ADMIN, ccId);
      adminUser = { sub: adminId, role: Role.ADMIN, command_center_id: ccId };

      // Seed logs with varying fields for testing filters
      // 1. Auth login (by admin)
      await seedAuditLog(ccId, adminId, AuditAction.AUTH_LOGIN, 'user_account');
      // 2. Incident claim (system action, no actor)
      await seedAuditLog(ccId, null, AuditAction.CLAIM_INCIDENT, 'incident');
      // 3. Incident resolution
      await seedAuditLog(
        ccId,
        adminId,
        AuditAction.RESOLVE_INCIDENT,
        'incident',
      );
    });

    it('filters by action', async () => {
      const result = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        action: [AuditAction.AUTH_LOGIN],
      });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].action).toBe(AuditAction.AUTH_LOGIN);
    });

    it('filters by category (target_entity)', async () => {
      const result = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        category: ['incident'],
      });

      expect(result.data).toHaveLength(2);
      expect(result.data.map((r) => r.action)).toEqual(
        expect.arrayContaining([
          AuditAction.CLAIM_INCIDENT,
          AuditAction.RESOLVE_INCIDENT,
        ]),
      );
    });

    it('filters by actorId', async () => {
      const result = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        actorId: adminId,
      });

      expect(result.data).toHaveLength(2);
      expect(result.data.map((r) => r.action)).toEqual(
        expect.arrayContaining([
          AuditAction.AUTH_LOGIN,
          AuditAction.RESOLVE_INCIDENT,
        ]),
      );
    });

    it('filters by from/to dates (inclusive UTC)', async () => {
      // Use a fixed time in the past to test date boundaries explicitly.
      // The DTO's normalizeBound will anchor a "YYYY-MM-DD" string to
      // 00:00:00.000Z and 23:59:59.999Z.
      const targetDay = '2026-10-15';

      // Insert logs exactly on the boundary, one before, one after
      await seedAuditLog(
        ccId,
        null,
        AuditAction.AUTH_LOGIN,
        'user_account',
        new Date(`${targetDay}T00:00:00.000Z`),
      );
      await seedAuditLog(
        ccId,
        null,
        AuditAction.AUTH_LOGIN,
        'user_account',
        new Date(`${targetDay}T23:59:59.999Z`),
      );
      await seedAuditLog(
        ccId,
        null,
        AuditAction.AUTH_LOGIN,
        'user_account',
        new Date('2026-10-16T00:00:00.000Z'), // out of bounds
      );

      const result = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        from: targetDay,
        to: targetDay,
      });

      // Should only get the two logs on the 15th, not the existing 3
      // from beforeEach (which are at `new Date()` / today).
      expect(result.data).toHaveLength(2);
    });
  });

  describe('Pagination (Keyset)', () => {
    let ccId: string;
    let adminUser: AuthenticatedUser;

    beforeEach(async () => {
      ccId = await seedCommandCenter(`Page CC ${randomUUID()}`);
      const adminId = await seedUser(Role.ADMIN, ccId);
      adminUser = { sub: adminId, role: Role.ADMIN, command_center_id: ccId };

      // Seed 5 logs with distinct, known timestamps in descending order
      for (let i = 1; i <= 5; i++) {
        // e.g., 2026-10-10T12:00:00, 11:00:00, 10:00:00 ...
        const date = new Date(`2026-10-10T12:00:0${i}.000Z`);
        await seedAuditLog(
          ccId,
          adminId,
          AuditAction.AUTH_LOGIN,
          'user_account',
          date,
        );
      }
    });

    it('paginates through records correctly using nextCursor', async () => {
      // 1. Fetch page 1
      const page1 = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        limit: 2,
      });

      expect(page1.data).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();

      // The first item should be the newest (12:00:05)
      expect(new Date(page1.data[0].createdAt).toISOString()).toBe(
        '2026-10-10T12:00:05.000Z',
      );
      // The second item should be the next newest (12:00:04)
      expect(new Date(page1.data[1].createdAt).toISOString()).toBe(
        '2026-10-10T12:00:04.000Z',
      );

      // 2. Fetch page 2
      const page2 = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        limit: 2,
        cursor: page1.nextCursor!,
      });

      expect(page2.data).toHaveLength(2);
      expect(page2.nextCursor).toBeTruthy();

      // Items 3 and 4
      expect(new Date(page2.data[0].createdAt).toISOString()).toBe(
        '2026-10-10T12:00:03.000Z',
      );
      expect(new Date(page2.data[1].createdAt).toISOString()).toBe(
        '2026-10-10T12:00:02.000Z',
      );

      // 3. Fetch page 3 (should be the last one, 1 item, no cursor)
      const page3 = await auditLogsService.getAllAuditLogs(adminUser, {
        commandCenterId: ccId,
        limit: 2,
        cursor: page2.nextCursor!,
      });

      expect(page3.data).toHaveLength(1);
      expect(page3.nextCursor).toBeNull();
      expect(new Date(page3.data[0].createdAt).toISOString()).toBe(
        '2026-10-10T12:00:01.000Z',
      );
    });
  });

  describe('Single Log Fetch & Partition Pruning', () => {
    let ccId: string;
    let logId: string;
    let adminUser: AuthenticatedUser;

    beforeEach(async () => {
      ccId = await seedCommandCenter(`Single CC ${randomUUID()}`);
      const adminId = await seedUser(Role.ADMIN, ccId);
      adminUser = { sub: adminId, role: Role.ADMIN, command_center_id: ccId };

      logId = await seedAuditLog(
        ccId,
        adminId,
        AuditAction.AUTH_LOGIN,
        'user_account',
      );
    });

    it('fetches a single log by ID', async () => {
      const result = await auditLogsService.getAuditLog(logId, adminUser, {
        commandCenterId: ccId,
      });

      expect(result.id).toBe(logId);
    });

    it('allows passing createdAt for partition pruning', async () => {
      // Get the exact timestamp stored in the DB
      const { rows } = await db.query<{ created_at: Date }>(
        `SELECT created_at FROM system_audit_log WHERE id = $1`,
        [logId],
      );
      const exactCreatedAt = rows[0].created_at;

      // Fetching with the exact timestamp should work
      const result = await auditLogsService.getAuditLog(logId, adminUser, {
        commandCenterId: ccId,
        createdAt: exactCreatedAt,
      });

      expect(result.id).toBe(logId);
    });

    it('throws 404 if log exists but belongs to another CC', async () => {
      const otherCcId = await seedCommandCenter(`Other CC ${randomUUID()}`);

      // Admin attempts to fetch a log from a different CC (but passing their own CC id)
      await expect(
        auditLogsService.getAuditLog(logId, adminUser, {
          commandCenterId: otherCcId, // triggers 403 before hitting DB
        }),
      ).rejects.toThrow(ForbiddenException);

      // Super Admin attempts to fetch by searching in the wrong CC
      const superUser: AuthenticatedUser = {
        sub: randomUUID(),
        role: Role.SUPER,
      };
      await expect(
        auditLogsService.getAuditLog(logId, superUser, {
          commandCenterId: otherCcId,
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
