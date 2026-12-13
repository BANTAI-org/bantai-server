import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppModule } from '../../../src/app.module';
import { CommandCenterService } from '../../../src/modules/command-center/command-center.service';
import { DatabaseService } from '../../../src/database/database.service';
import { EmailService } from '../../../src/modules/email/email.service';
import { Role } from '../../../src/common/enums/role-enum';
import { AccountStatusEnum } from '../../../src/modules/auth/enums/account-status.enum';
import { AvailabilityStatusEnum } from '../../../src/modules/responders/enums/availability-status.enum';
import { CCEnum } from '../../../src/modules/command-center/enums/cc.enum';

describe('CommandCenterService (Integration)', () => {
  let moduleRef: TestingModule;
  let service: CommandCenterService;
  let db: DatabaseService;
  let configService: ConfigService;

  const createdCCIds: string[] = [];
  const createdUserIds: string[] = [];

  // Mock EmailService to prevent real network calls during integration tests
  const mockEmailService = {
    sendActivationEmail: jest.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
  };

  // ---------------------------------------------------------
  // Seed Helpers
  // ---------------------------------------------------------
  async function seedCC(name: string): Promise<string> {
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
    createdCCIds.push(rows[0].id);
    return rows[0].id;
  }

  async function seedUser(
    role: Role,
    ccId: string | null = null,
    accountStatus: AccountStatusEnum = AccountStatusEnum.ACTIVE,
    availability: AvailabilityStatusEnum = AvailabilityStatusEnum.OFF_DUTY,
  ): Promise<string> {
    const email = `it-cc-${randomUUID()}@example.com`;
    const passwordHash =
      role === Role.DRIVER ||
      accountStatus === AccountStatusEnum.PENDING_ACTIVATION
        ? null
        : 'dummy-hash';

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, role, account_status, command_center_id, password_hash)
       VALUES ('Test', 'User', $1, $2, $3, $4, $5)
       RETURNING id`,
      [email, role, accountStatus, ccId, passwordHash],
    );
    const userId = rows[0].id;
    createdUserIds.push(userId);

    // Create r_profile for responders
    if (role === Role.RESPONDER) {
      await db.query(
        `INSERT INTO r_profile (user_id, agency, availability, last_active_at, call_sign)
         VALUES ($1, 'mdrrmo', $2, now(), 'MDRRMO-TEST')`,
        [userId, availability],
      );
    }

    return userId;
  }

  // ---------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------
  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Override EmailService so it doesn't hit the Resend API
      .overrideProvider(EmailService)
      .useValue(mockEmailService)
      .compile();

    service = moduleRef.get(CommandCenterService);
    db = moduleRef.get(DatabaseService);
    configService = moduleRef.get(ConfigService);

    const dbName = configService.getOrThrow<string>('DB_DATABASE');
    if (!dbName.endsWith('_test')) {
      throw new Error(`Refusing to run integration tests against "${dbName}"`);
    }
  });

  afterEach(async () => {
    if (createdUserIds.length > 0) {
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      createdUserIds.length = 0;
    }
    if (createdCCIds.length > 0) {
      await db.query(`DELETE FROM command_center WHERE id = ANY($1::uuid[])`, [
        createdCCIds,
      ]);
      createdCCIds.length = 0;
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  // ---------------------------------------------------------
  // Tests
  // ---------------------------------------------------------
  describe('Command Center CRUD', () => {
    it('creates and retrieves a command center', async () => {
      // Seed a valid super user so the audit log foreign key doesn't fail
      const superId = await seedUser(Role.SUPER);

      const created = await service.create(
        {
          name: 'Test Create CC',
          branch: 'Main',
          type: CCEnum.MDRRMO,
          location: { latitude: 14.6, longitude: 121.0 },
        },
        superId,
      );
      createdCCIds.push(created.id);

      expect(created.name).toBe('test create cc'); // sanitized

      const all = await service.getAll();
      expect(all).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: created.id })]),
      );
    });

    it('getMyCommandCenter returns the correct CC for admin', async () => {
      const ccId = await seedCC('Admin CC');
      const adminId = await seedUser(Role.ADMIN, ccId);

      const result = await service.getMyCommandCenter(adminId);
      expect(result?.id).toBe(ccId);
    });

    it('getMyCommandCenter returns null for super admin', async () => {
      const superId = await seedUser(Role.SUPER);
      const result = await service.getMyCommandCenter(superId);
      expect(result).toBeNull();
    });
  });

  describe('Responder Filtering', () => {
    it('filters by search text and status', async () => {
      const ccId = await seedCC('Filter CC');
      const adminId = await seedUser(Role.ADMIN, ccId);

      // Seed 3 responders
      await seedUser(Role.RESPONDER, ccId, AccountStatusEnum.ACTIVE);
      const targetId = await seedUser(
        Role.RESPONDER,
        ccId,
        AccountStatusEnum.ACTIVE,
      );

      // Update target's name to be searchable
      await db.query(
        `UPDATE user_account SET f_name = 'Target', l_name = 'Responder' WHERE id = $1`,
        [targetId],
      );

      const res = await service.filterResponders(adminId, ccId, {
        search: 'Target',
        status: [AccountStatusEnum.ACTIVE],
      });

      expect(res.data).toHaveLength(1);
      expect(res.data[0].id).toBe(targetId);
    });
  });

  describe('Responder Lifecycle', () => {
    it('deactivates and activates a responder', async () => {
      const ccId = await seedCC('Lifecycle CC');
      const adminId = await seedUser(Role.ADMIN, ccId);
      const responderId = await seedUser(Role.RESPONDER, ccId);

      // Deactivate
      await service.deactivateResponder(adminId, ccId, responderId);

      const {
        rows: [deactivated],
      } = await db.query<{ account_status: string; deleted_at: Date | null }>(
        `SELECT account_status, deleted_at FROM user_account WHERE id = $1`,
        [responderId],
      );
      expect(deactivated.account_status).toBe('deactivated');
      expect(deactivated.deleted_at).not.toBeNull();

      // Activate
      await service.activateResponder(adminId, ccId, responderId);

      const {
        rows: [activated],
      } = await db.query<{ account_status: string; deleted_at: Date | null }>(
        `SELECT account_status, deleted_at FROM user_account WHERE id = $1`,
        [responderId],
      );
      expect(activated.account_status).toBe('active');
      expect(activated.deleted_at).toBeNull();
    });
  });

  describe('Branch Reassignment (Super Only)', () => {
    it('reassigns an off_duty responder to a new branch', async () => {
      const cc1 = await seedCC('Reassign CC 1');
      const cc2 = await seedCC('Reassign CC 2');
      const superId = await seedUser(Role.SUPER);
      // Seed responder as OFF_DUTY
      const responderId = await seedUser(
        Role.RESPONDER,
        cc1,
        AccountStatusEnum.ACTIVE,
        AvailabilityStatusEnum.OFF_DUTY,
      );

      await service.reassignResponderBranch(superId, cc1, responderId, {
        targetCommandCenterId: cc2,
      });

      const {
        rows: [resp],
      } = await db.query<{ command_center_id: string }>(
        `SELECT command_center_id FROM user_account WHERE id = $1`,
        [responderId],
      );
      expect(resp.command_center_id).toBe(cc2);
    });

    it('fails to reassign an ON_DUTY responder', async () => {
      const cc1 = await seedCC('Reassign Fail CC 1');
      const cc2 = await seedCC('Reassign Fail CC 2');
      const superId = await seedUser(Role.SUPER);
      // Seed responder as ON_DUTY
      const responderId = await seedUser(
        Role.RESPONDER,
        cc1,
        AccountStatusEnum.ACTIVE,
        AvailabilityStatusEnum.ON_DUTY,
      );

      await expect(
        service.reassignResponderBranch(superId, cc1, responderId, {
          targetCommandCenterId: cc2,
        }),
      ).rejects.toThrow(NotFoundException); // Repo returns null, service throws 404
    });
  });

  describe('Email Update', () => {
    it('updates email for a pending_activation responder', async () => {
      const ccId = await seedCC('Email CC');
      const adminId = await seedUser(Role.ADMIN, ccId);
      const responderId = await seedUser(
        Role.RESPONDER,
        ccId,
        AccountStatusEnum.PENDING_ACTIVATION,
      );

      await service.updateEmail(
        'newemail@example.com',
        responderId,
        ccId,
        adminId,
      );

      const {
        rows: [resp],
      } = await db.query<{ email: string }>(
        `SELECT email FROM user_account WHERE id = $1`,
        [responderId],
      );
      expect(resp.email).toBe('newemail@example.com');

      // Optional: verify the email service was called
      expect(mockEmailService.sendActivationEmail).toHaveBeenCalledWith(
        'newemail@example.com',
        expect.any(String),
      );
    });

    it('fails to update email for an active responder', async () => {
      const ccId = await seedCC('Email Fail CC');
      const adminId = await seedUser(Role.ADMIN, ccId);
      const responderId = await seedUser(
        Role.RESPONDER,
        ccId,
        AccountStatusEnum.ACTIVE, // NOT pending_activation
      );

      await expect(
        service.updateEmail('newemail@example.com', responderId, ccId, adminId),
      ).rejects.toThrow(NotFoundException); // Repo throws 404 for non-pending
    });
  });
});
