import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import type { Redis } from 'ioredis';
import { createHash, randomUUID } from 'crypto';
import { AppModule } from '../../../src/app.module';
import { DatabaseService } from '../../../src/database/database.service';
import { ResponderService } from '../../../src/modules/responders/responders.service';
import {
  LiveLocation,
  RedisService,
} from '../../../src/modules/redis/redis.service';
import { REDIS_CLIENT } from '../../../src/modules/redis/provider/redis.provider';
import { SmsService } from '../../../src/modules/sms/sms.service';
import { EmailService } from '../../../src/modules/email/email.service';
import { EmailOtpService } from '../../../src/modules/email/email-otp.service';
import { Role } from '../../../src/common/enums/role-enum';
import { AccountStatusEnum } from '../../../src/modules/auth/enums/account-status.enum';
import { AvailabilityStatusEnum } from '../../../src/modules/responders/enums/availability-status.enum';
import { AgencyTypeEnum } from '../../../src/modules/responders/enums/agency-type.enum';
import { PoliceRank } from '../../../src/modules/responders/enums/police-rank.enum';
import { CreateResponderDto } from '../../../src/modules/responders/dto/create-responder.dto';
import { PatchResponderProfileDto } from '../../../src/modules/responders/dto/patch-responder-profile.dto';
import { PasswordResetIdentityDto } from '../../../src/modules/responders/dto/password-reset-identity.dto';
import { VerifyOtpDto } from '../../../src/modules/responders/dto/verify-otp.dto';
import { ResetPasswordDto } from '../../../src/modules/responders/dto/password-reset.dto';

const CC_LNG = 121.0;
const CC_LAT = 14.6;

/** Builds a GPS fix at the command center; override fields as needed. */
const fix = (overrides: Record<string, unknown> = {}): LiveLocation => ({
  latitude: CC_LAT,
  longitude: CC_LNG,
  accuracy_meters: 5,
  updated_at: Date.now(),
  ...overrides,
});

/** ~111 m north of the command center: outside the 50 m geofence. */
const FAR_LATITUDE = CC_LAT + 0.001;

const dtoOf = <T>(value: unknown): T => value as T;

const uniqueMobile = (): string =>
  `+639${Math.floor(Math.random() * 1e9)
    .toString()
    .padStart(9, '0')}`;

const waitFor = async (
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('ResponderService (Integration)', () => {
  let moduleRef: TestingModule;
  let service: ResponderService;
  let db: DatabaseService;
  let redisService: RedisService;
  let redis: Redis;
  let smsService: SmsService;
  let emailService: EmailService;
  let emailOtp: EmailOtpService;

  // Spies are kept in variables so assertions never read an unbound method.
  let smsSendOtp: jest.SpiedFunction<SmsService['sendOtp']>;
  let smsVerifyOtp: jest.SpiedFunction<SmsService['verifyOtp']>;
  let emailOtpSend: jest.SpiedFunction<EmailOtpService['send']>;
  let emailOtpVerify: jest.SpiedFunction<EmailOtpService['verify']>;
  let sendActivationEmail: jest.SpiedFunction<
    EmailService['sendActivationEmail']
  >;
  let getFresh: jest.SpiedFunction<RedisService['getFresh']>;
  let removeLocation: jest.SpiedFunction<RedisService['remove']>;

  const OLD_PASSWORD = 'OldPassword!1';
  const createdUserIds: string[] = [];
  const createdEmails: string[] = [];
  const createdCommandCenterIds: string[] = [];
  const redisKeys: string[] = [];

  /* ---------------------------- seed helpers --------------------------- */

  const uniqueEmail = () => `it-${randomUUID()}@example.com`;

  async function seedCommandCenter(): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO command_center (name, type, branch, location)
       VALUES (
         $1,
         (enum_range(NULL::cc_type))[1],
         'Test Branch',
         ST_SetSRID(ST_MakePoint($2::float8, $3::float8), 4326)::geography
       )
       RETURNING id`,
      [`it-cc-${randomUUID()}`, CC_LNG, CC_LAT],
    );
    createdCommandCenterIds.push(rows[0].id);
    return rows[0].id;
  }

  async function seedUser(opts: {
    role: Role;
    commandCenterId?: string | null;
    mNumber?: string | null;
  }) {
    const email = uniqueEmail();
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, m_number, password_hash, role,
          account_status, command_center_id)
       VALUES ('Test', 'User', $1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        email,
        opts.mNumber ?? null,
        await bcrypt.hash(OLD_PASSWORD, 4),
        opts.role,
        AccountStatusEnum.ACTIVE,
        opts.commandCenterId ?? null,
      ],
    );
    createdUserIds.push(rows[0].id);
    redisKeys.push(
      `pwreset:cooldown:${rows[0].id}`,
      `pwreset:sends:${rows[0].id}`,
      `pwreset:attempts:${rows[0].id}`,
    );
    return { id: rows[0].id, email };
  }

  /**
   * Seeds a barangay_tanod responder: chck_agency_requirements puts no
   * call sign or rank condition on that agency, and rank defaults to 'none'.
   */
  async function seedResponder(
    ccId: string,
    opts: {
      availability?: AvailabilityStatusEnum;
      shiftEndsAt?: Date | null;
      mNumber?: string | null;
    } = {},
  ) {
    const user = await seedUser({
      role: Role.RESPONDER,
      commandCenterId: ccId,
      mNumber: opts.mNumber,
    });
    await db.query(
      `INSERT INTO r_profile
         (user_id, agency, call_sign, rank, availability, shift_ends_at)
       VALUES ($1, $2, $3, $4, $5::availability_status, $6)`,
      [
        user.id,
        'barangay_tanod',
        null,
        PoliceRank.NONE,
        opts.availability ?? AvailabilityStatusEnum.OFF_DUTY,
        opts.shiftEndsAt ?? null,
      ],
    );
    return user;
  }

  async function seedSession(userId: string): Promise<string> {
    const hash = randomUUID();
    await db.query(
      `INSERT INTO user_session (user_id, refresh_token_hash, expires_at)
       VALUES ($1, $2, now() + interval '1 day')`,
      [userId, hash],
    );
    return hash;
  }

  async function sessionsOf(userId: string) {
    const { rows } = await db.query<{
      refresh_token_hash: string;
      is_revoked: boolean;
    }>(
      `SELECT refresh_token_hash, is_revoked FROM user_session
       WHERE user_id = $1`,
      [userId],
    );
    return rows;
  }

  async function availabilityOf(userId: string) {
    const { rows } = await db.query<{
      availability: AvailabilityStatusEnum;
      shift_ends_at: Date | null;
    }>(`SELECT availability, shift_ends_at FROM r_profile WHERE user_id = $1`, [
      userId,
    ]);
    return rows[0];
  }

  async function passwordHashOf(userId: string): Promise<string> {
    const { rows } = await db.query<{ password_hash: string }>(
      `SELECT password_hash FROM user_account WHERE id = $1`,
      [userId],
    );
    return rows[0].password_hash;
  }

  const tokenKey = (token: string) =>
    `pwreset:token:${createHash('sha256').update(token).digest('hex')}`;

  /* ------------------------------ lifecycle ---------------------------- */

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    service = moduleRef.get(ResponderService, { strict: false });
    db = moduleRef.get(DatabaseService);
    redisService = moduleRef.get(RedisService, { strict: false });
    redis = moduleRef.get<Redis>(REDIS_CLIENT, { strict: false });
    smsService = moduleRef.get(SmsService, { strict: false });
    emailService = moduleRef.get(EmailService, { strict: false });
    emailOtp = moduleRef.get(EmailOtpService, { strict: false });

    // Safety: these tests insert and delete data
    const dbName = moduleRef
      .get(ConfigService)
      .getOrThrow<string>('DB_DATABASE');
    if (!dbName.endsWith('_test')) {
      throw new Error(`Refusing to run integration tests against "${dbName}"`);
    }
  });

  beforeEach(() => {
    // Nothing leaves the machine: SMS, email and live GPS are stubbed.
    smsSendOtp = jest.spyOn(smsService, 'sendOtp');
    smsSendOtp.mockResolvedValue({ expires_in_seconds: 600 });
    smsVerifyOtp = jest.spyOn(smsService, 'verifyOtp');
    smsVerifyOtp.mockResolvedValue(undefined);
    emailOtpSend = jest.spyOn(emailOtp, 'send');
    emailOtpSend.mockResolvedValue(undefined);
    emailOtpVerify = jest.spyOn(emailOtp, 'verify');
    emailOtpVerify.mockResolvedValue(true);
    sendActivationEmail = jest.spyOn(emailService, 'sendActivationEmail');
    sendActivationEmail.mockResolvedValue(undefined);
    getFresh = jest.spyOn(redisService, 'getFresh');
    getFresh.mockResolvedValue(fix());
    removeLocation = jest.spyOn(redisService, 'remove');
    removeLocation.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();

    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM user_account WHERE email = ANY($1::text[])`,
      [createdEmails],
    );
    const ids = [...createdUserIds, ...rows.map((r) => r.id)];

    if (ids.length > 0) {
      await db.query(
        `DELETE FROM account_action_token WHERE user_id = ANY($1::uuid[])`,
        [ids],
      );
      // r_profile, user_session and notification cascade from user_account.
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        ids,
      ]);
    }
    if (createdCommandCenterIds.length > 0) {
      await db.query(`DELETE FROM command_center WHERE id = ANY($1::uuid[])`, [
        createdCommandCenterIds,
      ]);
    }
    if (redisKeys.length > 0) {
      await redis.del(...redisKeys);
    }

    createdUserIds.length = 0;
    createdEmails.length = 0;
    createdCommandCenterIds.length = 0;
    redisKeys.length = 0;
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  /* ------------------------------------------------------------------ */
  describe('createResponder', () => {
    const rank = Object.values(PoliceRank).find((r) => r !== PoliceRank.NONE);

    it('creates a pending police responder, activation token and audit log', async () => {
      const ccId = await seedCommandCenter();
      const actor = await seedUser({
        role: Role.ADMIN,
        commandCenterId: ccId,
      });
      const email = uniqueEmail();
      createdEmails.push(email);

      const { id } = await service.createResponder(
        dtoOf<CreateResponderDto>({
          f_name: 'Juan',
          l_name: 'Cruz',
          email,
          agency: AgencyTypeEnum.POLICE,
          call_sign: `IT-${randomUUID().slice(0, 8)}`,
          rank,
        }),
        ccId,
        actor.id,
      );

      const user = await db.query<{
        account_status: AccountStatusEnum;
        password_hash: string | null;
        role: Role;
      }>(
        `SELECT account_status, password_hash, role
         FROM user_account WHERE id = $1`,
        [id],
      );
      expect(user.rows[0]).toMatchObject({
        account_status: AccountStatusEnum.PENDING_ACTIVATION,
        password_hash: null,
        role: Role.RESPONDER,
      });
      expect(await availabilityOf(id)).toBeDefined();

      const tokens = await db.query<{ purpose: string }>(
        `SELECT purpose FROM account_action_token WHERE user_id = $1`,
        [id],
      );
      expect(tokens.rows.map((t) => t.purpose)).toEqual(['activation']);
      expect(sendActivationEmail).toHaveBeenCalledWith(
        email,
        expect.any(String),
      );

      const audit = await db.query(
        `SELECT 1 FROM system_audit_log
         WHERE target_id = $1 AND actor_id = $2`,
        [id, actor.id],
      );
      expect(audit.rows).toHaveLength(1);
    });

    it('creates an admin without an r_profile row', async () => {
      const ccId = await seedCommandCenter();
      const actor = await seedUser({ role: Role.SUPER });
      const email = uniqueEmail();
      createdEmails.push(email);

      const { id } = await service.createResponder(
        dtoOf<CreateResponderDto>({
          f_name: 'Ana',
          l_name: 'Admin',
          email,
          role: Role.ADMIN,
        }),
        ccId,
        actor.id,
      );

      expect(await availabilityOf(id)).toBeUndefined();
    });

    it('rejects a duplicate email with a 409', async () => {
      const ccId = await seedCommandCenter();
      const actor = await seedUser({ role: Role.SUPER });
      const existing = await seedUser({
        role: Role.ADMIN,
        commandCenterId: ccId,
      });

      await expect(
        service.createResponder(
          dtoOf<CreateResponderDto>({
            f_name: 'Dup',
            l_name: 'Licate',
            email: existing.email,
            role: Role.ADMIN,
          }),
          ccId,
          actor.id,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('keeps the account when the activation email fails', async () => {
      const ccId = await seedCommandCenter();
      const actor = await seedUser({ role: Role.SUPER });
      const email = uniqueEmail();
      createdEmails.push(email);
      sendActivationEmail.mockRejectedValue(new Error('smtp down'));

      await expect(
        service.createResponder(
          dtoOf<CreateResponderDto>({
            f_name: 'No',
            l_name: 'Mail',
            email,
            role: Role.ADMIN,
          }),
          ccId,
          actor.id,
        ),
      ).rejects.toThrow(/account was created/i);

      const { rows } = await db.query(
        `SELECT 1 FROM user_account WHERE email = $1`,
        [email],
      );
      expect(rows).toHaveLength(1);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('duty status', () => {
    it('goes on duty with the requested timer, using the Redis fix', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      const before = Date.now();

      const result = await service.goOnDuty(user.id, 60);

      expect(getFresh).toHaveBeenCalledWith(user.id, 30_000);
      expect(result.availability).toBe(AvailabilityStatusEnum.ON_DUTY);

      const state = await availabilityOf(user.id);
      expect(state.availability).toBe(AvailabilityStatusEnum.ON_DUTY);
      const endsAt = new Date(state.shift_ends_at as Date).getTime();
      expect(endsAt).toBeGreaterThanOrEqual(before + 59 * 60_000);
      expect(endsAt).toBeLessThan(before + 61 * 60_000);
    });

    it('rejects going on duty outside the geofence (403) and changes nothing', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      getFresh.mockResolvedValue(fix({ latitude: FAR_LATITUDE }));

      await expect(service.goOnDuty(user.id)).rejects.toThrow(
        ForbiddenException,
      );
      expect((await availabilityOf(user.id)).availability).toBe(
        AvailabilityStatusEnum.OFF_DUTY,
      );
    });

    it('rejects a missing or inaccurate GPS fix (400) before touching the DB', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);

      getFresh.mockResolvedValue(null);
      await expect(service.goOnDuty(user.id)).rejects.toThrow(
        BadRequestException,
      );

      getFresh.mockResolvedValue(fix({ accuracy_meters: 40 }));
      await expect(service.goOnDuty(user.id)).rejects.toThrow(/too weak/);

      expect((await availabilityOf(user.id)).availability).toBe(
        AvailabilityStatusEnum.OFF_DUTY,
      );
    });

    it('returns 409 when already on duty', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() + 3600_000),
      });

      await expect(service.goOnDuty(user.id)).rejects.toThrow(
        'You are already on duty.',
      );
    });

    it('returns 404 for a user without a responder profile', async () => {
      const ccId = await seedCommandCenter();
      const admin = await seedUser({
        role: Role.ADMIN,
        commandCenterId: ccId,
      });

      await expect(service.goOnDuty(admin.id)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('goes off duty, clears the timer and stops tracking', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() + 3600_000),
      });

      const result = await service.goOffDuty(user.id);

      expect(result).toEqual({
        availability: AvailabilityStatusEnum.OFF_DUTY,
        shift_ends_at: null,
      });
      const state = await availabilityOf(user.id);
      expect(state.availability).toBe(AvailabilityStatusEnum.OFF_DUTY);
      expect(state.shift_ends_at).toBeNull();
      expect(removeLocation).toHaveBeenCalledWith(user.id, 'responder');
    });

    it('expireDueShifts ends due shifts and leaves the others', async () => {
      const ccId = await seedCommandCenter();
      const due = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() - 60_000),
      });
      const notDue = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() + 3600_000),
      });

      const count = await service.expireDueShifts();

      expect(count).toBeGreaterThanOrEqual(1);
      expect((await availabilityOf(due.id)).availability).toBe(
        AvailabilityStatusEnum.OFF_DUTY,
      );
      expect((await availabilityOf(notDue.id)).availability).toBe(
        AvailabilityStatusEnum.ON_DUTY,
      );
      expect(removeLocation).toHaveBeenCalledWith(due.id, 'responder');
      expect(removeLocation).not.toHaveBeenCalledWith(notDue.id, 'responder');
    });
  });

  /* ------------------------------------------------------------------ */
  describe('getCurrentAvailability', () => {
    it('reports seconds left for an active shift', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() + 90_000),
      });

      const res = await service.getCurrentAvailability(user.id);

      expect(res.isOnDuty).toBe(true);
      expect(res.shiftSecondsLeft).toBeGreaterThan(80);
      expect(res.shiftSecondsLeft).toBeLessThanOrEqual(90);
    });

    it('treats an expired but unswept shift as off duty', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId, {
        availability: AvailabilityStatusEnum.ON_DUTY,
        shiftEndsAt: new Date(Date.now() - 5_000),
      });

      const res = await service.getCurrentAvailability(user.id);

      expect(res.isOnDuty).toBe(false);
      expect(res.shiftSecondsLeft).toBe(0);
    });

    it('returns 404 for an unknown user', async () => {
      await expect(
        service.getCurrentAvailability(randomUUID()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('updateProfile', () => {
    it('requires phone_verified_at for a new mobile number', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);

      await expect(
        service.updateProfile(
          user.id,
          dtoOf<PatchResponderProfileDto>({ m_number: '+639171234567' }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('persists a verified mobile number', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      const mNumber = uniqueMobile();

      const profile = await service.updateProfile(
        user.id,
        dtoOf<PatchResponderProfileDto>({
          m_number: mNumber,
          phone_verified_at: new Date().toISOString(),
        }),
      );

      expect(profile?.m_number).toBe(mNumber);
      expect(profile?.phone_verified_at).not.toBeNull();
    });
  });

  /* ------------------------------------------------------------------ */
  describe('changePassword', () => {
    it('stores the new hash, returns tokens and signs out other sessions', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      const oldSession = await seedSession(user.id);

      const tokens = await service.changePassword(
        user.id,
        OLD_PASSWORD,
        'BrandNew!Pass9',
      );

      expect(tokens.accessToken).toEqual(expect.any(String));
      expect(tokens.refreshToken).toEqual(expect.any(String));
      expect(
        await bcrypt.compare('BrandNew!Pass9', await passwordHashOf(user.id)),
      ).toBe(true);

      const sessions = await sessionsOf(user.id);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].refresh_token_hash).not.toBe(oldSession);
    });

    it('rejects a wrong current password and writes nothing', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      const before = await passwordHashOf(user.id);

      await expect(
        service.changePassword(user.id, 'wrong', 'BrandNew!Pass9'),
      ).rejects.toThrow(UnauthorizedException);

      expect(await passwordHashOf(user.id)).toBe(before);
    });

    it('rejects reusing the current password', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);

      await expect(
        service.changePassword(user.id, OLD_PASSWORD, OLD_PASSWORD),
      ).rejects.toThrow(BadRequestException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('forgot-password flow (email)', () => {
    const request = (dto: Record<string, unknown>) =>
      service.requestPasswordResetOtp(dtoOf<PasswordResetIdentityDto>(dto));
    const verify = (dto: Record<string, unknown>) =>
      service.verifyPasswordResetOtp(dtoOf<VerifyOtpDto>(dto));

    it('request, verify and reset works end to end, and the token is single-use', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);

      await request({ email: user.email });
      await waitFor(() => emailOtpSend.mock.calls.length > 0);
      expect(emailOtpSend).toHaveBeenCalledWith(
        user.email.toLowerCase(),
        expect.any(String),
      );

      const { resetToken } = await verify({
        email: user.email,
        otp_code: '123456',
      });
      redisKeys.push(tokenKey(resetToken));
      expect(resetToken).toMatch(/^[0-9a-f]{64}$/);

      const oldSession = await seedSession(user.id);
      await service.resetPassword(
        dtoOf<ResetPasswordDto>({
          reset_token: resetToken,
          new_password: 'ResetPass!42',
        }),
      );

      expect(
        await bcrypt.compare('ResetPass!42', await passwordHashOf(user.id)),
      ).toBe(true);
      const sessions = await sessionsOf(user.id);
      expect(sessions.find((s) => s.refresh_token_hash === oldSession)).toEqual(
        expect.objectContaining({ is_revoked: true }),
      );

      await expect(
        service.resetPassword(
          dtoOf<ResetPasswordDto>({
            reset_token: resetToken,
            new_password: 'AnotherPass!43',
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('sends only one code during the cooldown', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);

      await request({ email: user.email });
      await waitFor(() => emailOtpSend.mock.calls.length === 1);
      await request({ email: user.email });
      await sleep(150);

      expect(emailOtpSend).toHaveBeenCalledTimes(1);
    });

    it('answers the same for an unknown email and sends nothing', async () => {
      const known = await seedResponder(await seedCommandCenter());
      const knownRes = await request({ email: known.email });
      const unknownRes = await request({ email: uniqueEmail() });
      await sleep(150);

      expect(unknownRes).toEqual(knownRes);
      expect(emailOtpSend).toHaveBeenCalledTimes(1);
    });

    it('rejects a wrong code and issues no token', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      emailOtpVerify.mockResolvedValue(false);

      await expect(
        verify({ email: user.email, otp_code: '000000' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('locks out guessing after too many attempts', async () => {
      const ccId = await seedCommandCenter();
      const user = await seedResponder(ccId);
      emailOtpVerify.mockResolvedValue(false);

      let lastMessage = '';
      for (let i = 0; i < 12; i++) {
        lastMessage = await verify({ email: user.email, otp_code: '000000' })
          .then(() => '')
          .catch((e: Error) => e.message);
        if (/too many/i.test(lastMessage)) break;
      }

      expect(lastMessage).toMatch(/too many incorrect attempts/i);
    });

    it('rejects an unknown reset token', async () => {
      await expect(
        service.resetPassword(
          dtoOf<ResetPasswordDto>({
            reset_token: randomUUID(),
            new_password: 'ResetPass!42',
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('forgot-password flow (SMS)', () => {
    it('sends SMS to the number given and verifies through the SMS service', async () => {
      const ccId = await seedCommandCenter();
      const mNumber = uniqueMobile();
      await seedResponder(ccId, { mNumber });

      await service.requestPasswordResetOtp(
        dtoOf<PasswordResetIdentityDto>({ m_number: mNumber }),
      );
      await waitFor(() => smsSendOtp.mock.calls.length > 0);
      expect(smsSendOtp).toHaveBeenCalledWith(mNumber);

      const { resetToken } = await service.verifyPasswordResetOtp(
        dtoOf<VerifyOtpDto>({ m_number: mNumber, otp_code: '123456' }),
      );
      redisKeys.push(tokenKey(resetToken));

      expect(smsVerifyOtp).toHaveBeenCalledWith(mNumber, '123456');
      expect(resetToken).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
