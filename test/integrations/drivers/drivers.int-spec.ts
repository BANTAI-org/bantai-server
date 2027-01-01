import {
  describe,
  test,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  jest,
} from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import Redis from 'ioredis';
import { DatabaseModule } from '../../../src/database/database.module';
import { DatabaseService } from '../../../src/database/database.service';
import { queryRows } from '../../../src/common/utils/cursor-pagination-helper.util';
import { Role } from '../../../src/common/enums/role-enum';
import { DriverService } from '../../../src/modules/drivers/drivers.service';
import { DriverRepository } from '../../../src/modules/drivers/drivers.repository';
import { CreateDriverDto } from '../../../src/modules/drivers/dto/create-driver.dto';
import { DutyStatusEnum } from '../../../src/modules/drivers/enums/duty-status.enum';
import { SOCIAL_IDENTITY_VERIFIERS } from '../../../src/modules/drivers/types/social-identity-provider.type';
import {
  RESET_MAX_SENDS_PER_HOUR,
  RESET_MAX_VERIFY_ATTEMPTS,
  RESET_OTP_PURPOSE,
  RESET_RESEND_COOLDOWN_SECONDS,
} from '../../../src/modules/drivers/util/otp-policey.util';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { EmailOtpService } from '../../../src/modules/email/email-otp.service';
import { SmsService } from '../../../src/modules/sms/sms.service';
import { DistanceService } from '../../../src/modules/redis/distance.service';
import { REDIS_CLIENT } from '../../../src/modules/redis/provider/redis.provider';
import { AuthProviderEnum } from '../../../src/modules/responders/enums/auth-provider.enum';
import { ServiceProviderEnum } from '../../../src/modules/responders/enums/service-provider.enum';
import { BloodTypeEnum } from '../../../src/modules/responders/enums/blood-type.enum';
import { RichDataAudienceEnum } from '../../../src/modules/incidents/enums/rich-data-audience.enum';

/**
 * Integration test: real DriverService + DriverRepository against the real
 * Postgres schema (migrations applied) and real Redis. Only the outward
 * facing collaborators are mocked: SMS / email OTP delivery, token signing,
 * social-login verifiers and the distance tracker.
 *
 * Every driver is created with random unique values and removed in afterAll.
 * Point DATABASE_URL / REDIS_URL at disposable instances.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const ok = undefined as never;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const digits = (n: number) =>
  Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');
const resetTokenKey = (token: string) =>
  `pwreset:token:${createHash('sha256').update(token).digest('hex')}`;

/** Retries an assertion until it passes (for fire-and-forget work). */
async function waitFor(assertion: () => void, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await sleep(25);
    }
  }
}

const NON_INDEPENDENT_PROVIDER = Object.values(ServiceProviderEnum).find(
  (p) => p !== ServiceProviderEnum.INDEPENDENT,
) as ServiceProviderEnum;

const makeDto = (
  overrides: Partial<CreateDriverDto> = {},
): CreateDriverDto => ({
  f_name: 'Juan',
  l_name: 'Dela Cruz',
  date_of_birth: '1990-05-20',
  address: '123 Rizal Street, Quezon City',
  m_number: `+639${digits(9)}`,
  email: `driver-${randomUUID()}@example.test`,
  auth_provider: AuthProviderEnum.LOCAL,
  password: 'StrongPass123!',
  service_provider: ServiceProviderEnum.INDEPENDENT,
  license_number: 'A-MT',
  license_expires_at: '2028-08-31',
  years_riding: 8,
  plate_number: `T${digits(6)}`,
  vehicle_model: 'Honda Click 150i',
  vehicle_color: 'Matte black',
  blood_type: BloodTypeEnum.O_PLUS,
  medical_conditions: 'None',
  emergency_contacts: [
    { name: 'Maria Santos', relation: 'Spouse', number: '+639171234568' },
  ],
  data_sharing_consent: true,
  ...overrides,
});

describe('Drivers (integration)', () => {
  let moduleRef: TestingModule;
  let service: DriverService;
  let repository: DriverRepository;
  let db: DatabaseService;
  let redis: Redis;
  let subscriber: Redis;

  const createdUserIds: string[] = [];
  const tokenKeys = new Set<string>();
  let dutyMessages: string[] = [];

  const mockSms = {
    sendOtp: jest.fn<SmsService['sendOtp']>(),
    verifyOtp: jest.fn<SmsService['verifyOtp']>(),
  };
  const mockEmailOtp = {
    send: jest.fn<EmailOtpService['send']>(),
    verify: jest.fn<EmailOtpService['verify']>(),
  };
  const mockAuth = { generateTokens: jest.fn<AuthService['generateTokens']>() };
  const mockDistance = {
    startSession: jest.fn<DistanceService['startSession']>(),
    endSession: jest.fn<DistanceService['endSession']>(),
  };
  const mockGoogleVerify =
    jest.fn<
      (idToken: string) => Promise<{ provider_id: string; email: string }>
    >();
  const verifiers = {
    [AuthProviderEnum.GOOGLE]: { verify: mockGoogleVerify },
    [AuthProviderEnum.APPLE]: {
      verify:
        jest.fn<
          (idToken: string) => Promise<{ provider_id: string; email: string }>
        >(),
    },
  };

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------
  async function createDriver(
    overrides: Partial<CreateDriverDto> = {},
  ): Promise<{ id: string; dto: CreateDriverDto }> {
    const dto = makeDto(overrides);
    const { id } = await service.createDriver(dto, new Date());
    createdUserIds.push(id);
    return { id, dto };
  }

  const softDelete = (id: string) =>
    db.query(`UPDATE user_account SET deleted_at = now() WHERE id = $1::uuid`, [
      id,
    ]);

  const getAccount = async (id: string) => {
    const [row] = await queryRows<{
      email: string;
      m_number: string;
      m_name: string | null;
      password_hash: string | null;
      phone_verified_at: Date | null;
      email_verified_at: Date | null;
    }>(
      db,
      `SELECT email, m_number, m_name, password_hash, phone_verified_at, email_verified_at
         FROM user_account WHERE id = $1::uuid`,
      [id],
    );
    return row;
  };

  const getProfileRow = async (id: string) => {
    const [row] = await queryRows<{
      service_provider: string;
      service_id: string | null;
      duty_status: string;
      shift_ends_at: Date | null;
      address: string;
    }>(
      db,
      `SELECT service_provider::text AS service_provider, service_id,
              duty_status::text AS duty_status, shift_ends_at, address
         FROM d_profile WHERE user_id = $1::uuid`,
      [id],
    );
    return row;
  };

  const countUsersWithEmail = async (email: string) => {
    const [row] = await queryRows<{ count: string }>(
      db,
      `SELECT count(*)::text AS count FROM user_account WHERE email = $1`,
      [email],
    );
    return Number(row.count);
  };

  // -------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------
  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    subscriber = new Redis(REDIS_URL);
    await subscriber.subscribe('duty:updates');
    subscriber.on('message', (_channel, message) => dutyMessages.push(message));

    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), DatabaseModule],
      providers: [
        DriverService,
        DriverRepository,
        { provide: SOCIAL_IDENTITY_VERIFIERS, useValue: verifiers },
        { provide: SmsService, useValue: mockSms },
        { provide: EmailOtpService, useValue: mockEmailOtp },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: AuthService, useValue: mockAuth },
        { provide: DistanceService, useValue: mockDistance },
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(DriverService);
    repository = moduleRef.get(DriverRepository);
    db = moduleRef.get(DatabaseService, { strict: false });
  }, 30_000);

  beforeEach(() => {
    mockSms.sendOtp.mockReset().mockResolvedValue(ok);
    mockSms.verifyOtp.mockReset().mockResolvedValue(ok);
    mockEmailOtp.send.mockReset().mockResolvedValue(ok);
    mockEmailOtp.verify.mockReset().mockResolvedValue(true);
    mockAuth.generateTokens.mockReset().mockResolvedValue({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });
    mockDistance.startSession.mockReset().mockResolvedValue(ok);
    mockDistance.endSession.mockReset().mockResolvedValue(ok);
    mockGoogleVerify.mockReset();
    dutyMessages = [];
  });

  afterEach(async () => {
    const keys = [
      ...createdUserIds.flatMap((id) => [
        `pwreset:cooldown:${id}`,
        `pwreset:sends:${id}`,
        `pwreset:attempts:${id}`,
      ]),
      ...tokenKeys,
    ];
    if (keys.length > 0) await redis.del(...keys);
    tokenKeys.clear();
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await db.query(
        `DELETE FROM user_identity WHERE user_id = ANY($1::uuid[])`,
        [createdUserIds],
      );
      await db.query(`DELETE FROM d_profile WHERE user_id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
    }
    await subscriber.quit();
    await redis.quit();
    await moduleRef.close();
  }, 30_000);

  // -------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------
  describe('registration', () => {
    test('createDriver stores the account and profile and the profile can be read back', async () => {
      const phoneVerifiedAt = new Date('2026-12-11T00:00:00.000Z');
      const dto = makeDto();

      const { id } = await service.createDriver(dto, phoneVerifiedAt);
      createdUserIds.push(id);

      const account = await getAccount(id);
      expect(account.email).toBe(dto.email.toLowerCase());
      expect(account.email_verified_at).toBeNull();
      expect(account.phone_verified_at?.toISOString()).toBe(
        phoneVerifiedAt.toISOString(),
      );
      expect(account.password_hash).toMatch(/^\$2[aby]\$/);
      expect(
        await bcrypt.compare('StrongPass123!', account.password_hash as string),
      ).toBe(true);

      const profile = await service.getDriverProfile(id);
      expect(profile).toMatchObject({
        id,
        f_name: 'Juan',
        l_name: 'Dela Cruz',
        email: dto.email.toLowerCase(),
        m_number: dto.m_number,
        service_provider: ServiceProviderEnum.INDEPENDENT,
        plate_number: dto.plate_number,
        blood_type: BloodTypeEnum.O_PLUS,
        address: dto.address,
        date_of_birth: '1990-05-20',
        license_number: dto.license_number,
        license_expires_at: '2028-08-31',
        years_riding: 8,
        vehicle_model: 'Honda Click 150i',
        vehicle_color: 'Matte black',
        medical_conditions: 'None',
        emergency_contacts: dto.emergency_contacts,
      });
      expect(profile?.data_sharing_consented_at).toBeTruthy();
    });

    test('stores service_id for operator-affiliated drivers and null for independent riders', async () => {
      const affiliated = await createDriver({
        service_provider: NON_INDEPENDENT_PROVIDER,
        service_id: `OP-${digits(6)}`,
      });
      const independent = await createDriver({
        service_id: 'SHOULD-BE-DROPPED',
      });

      expect((await getProfileRow(affiliated.id)).service_id).toBe(
        affiliated.dto.service_id,
      );
      expect((await getProfileRow(independent.id)).service_id).toBeNull();
    });

    test('a Google sign-up links the provider identity and leaves no password', async () => {
      const providerId = `google-${randomUUID()}`;
      const email = `social-${randomUUID()}@example.test`;
      mockGoogleVerify.mockResolvedValue({ provider_id: providerId, email });

      const { id } = await createDriver({
        auth_provider: AuthProviderEnum.GOOGLE,
        password: undefined,
        social_id_token: 'valid-id-token',
        email: 'ignored@example.test', // the verified token email wins
      });

      const account = await getAccount(id);
      expect(account.email).toBe(email);
      expect(account.password_hash).toBeNull();
      expect(account.email_verified_at).not.toBeNull();

      const identities = await queryRows<{
        provider: string;
        provider_id: string;
        provider_email: string;
      }>(
        db,
        `SELECT provider::text AS provider, provider_id, provider_email
           FROM user_identity WHERE user_id = $1::uuid`,
        [id],
      );
      expect(identities).toEqual([
        {
          provider: AuthProviderEnum.GOOGLE,
          provider_id: providerId,
          provider_email: email,
        },
      ]);
    });

    test('rejects a duplicate email with ConflictException and creates nothing', async () => {
      const first = await createDriver();

      await expect(
        service.createDriver(makeDto({ email: first.dto.email }), new Date()),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(await countUsersWithEmail(first.dto.email.toLowerCase())).toBe(1);
    });

    test('rejects a duplicate mobile number with ConflictException', async () => {
      const first = await createDriver();

      await expect(
        service.createDriver(
          makeDto({ m_number: first.dto.m_number }),
          new Date(),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    test('rolls the account back when the profile insert fails', async () => {
      const dto = makeDto({ blood_type: 'not-a-blood-type' as BloodTypeEnum });

      await expect(
        service.createDriver(dto, new Date()),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(await countUsersWithEmail(dto.email.toLowerCase())).toBe(0);
    });

    test('registerDriver returns the new id together with the signed tokens', async () => {
      const dto = makeDto();

      const result = await service.registerDriver(dto, new Date());
      createdUserIds.push(result.id);

      expect(mockAuth.generateTokens).toHaveBeenCalledWith(
        result.id,
        Role.DRIVER,
        null,
      );
      expect(result).toMatchObject({
        id: result.id,
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
      });
      expect(await getAccount(result.id)).toBeDefined();
    });
  });

  // -------------------------------------------------------------------
  // Profile
  // -------------------------------------------------------------------
  describe('profile', () => {
    test('getDriverProfile returns null for unknown and soft-deleted drivers', async () => {
      const { id } = await createDriver();
      expect(await service.getDriverProfile(id)).not.toBeNull();

      await softDelete(id);

      expect(await service.getDriverProfile(id)).toBeNull();
      expect(await service.getDriverProfile(randomUUID())).toBeNull();
    });

    test('updateProfile patches both tables and leaves other fields untouched', async () => {
      const { id, dto } = await createDriver({ m_name: 'Santos' });
      const contacts = [
        { name: 'Pedro Reyes', relation: 'Brother', number: '+639171111111' },
        { name: 'Ana Lopez', relation: 'Friend', number: '+639172222222' },
      ];

      const updated = await service.updateProfile(id, {
        f_name: 'Pedro',
        address: 'New Address, Mandaluyong',
        years_riding: 3,
        emergency_contacts: contacts,
      });

      expect(updated).toMatchObject({
        id,
        f_name: 'Pedro',
        address: 'New Address, Mandaluyong',
        years_riding: 3,
        emergency_contacts: contacts,
        // untouched
        l_name: dto.l_name,
        m_name: 'Santos',
        plate_number: dto.plate_number,
        email: dto.email.toLowerCase(),
      });
    });

    test('an explicit null clears a nullable column', async () => {
      const { id } = await createDriver({ m_name: 'Santos' });

      await service.updateProfile(id, {
        m_name: null,
      });

      expect((await getAccount(id)).m_name).toBeNull();
    });

    test('changing the mobile number stamps the supplied verification time', async () => {
      const { id } = await createDriver();
      const newNumber = `+639${digits(9)}`;
      const verifiedAt = new Date('2026-12-11T05:00:00.000Z');

      await service.updateProfile(id, { m_number: newNumber }, verifiedAt);

      const account = await getAccount(id);
      expect(account.m_number).toBe(newNumber);
      expect(account.phone_verified_at?.toISOString()).toBe(
        verifiedAt.toISOString(),
      );
    });

    test('switching to an independent rider clears service_id', async () => {
      const { id } = await createDriver({
        service_provider: NON_INDEPENDENT_PROVIDER,
        service_id: `OP-${digits(6)}`,
      });

      await service.updateProfile(id, {
        service_provider: ServiceProviderEnum.INDEPENDENT,
      });

      const row = await getProfileRow(id);
      expect(row.service_provider).toBe(ServiceProviderEnum.INDEPENDENT);
      expect(row.service_id).toBeNull();
    });

    test('throws NotFoundException for unknown and soft-deleted drivers', async () => {
      const { id } = await createDriver();

      await expect(
        service.updateProfile(randomUUID(), {
          f_name: 'Pedro',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);

      await softDelete(id);
      await expect(
        service.updateProfile(id, { f_name: 'Pedro' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    test('a mobile number conflict rolls back the whole composite patch', async () => {
      const taken = await createDriver();
      const { id, dto } = await createDriver();

      await expect(
        service.updateProfile(
          id,
          {
            m_number: taken.dto.m_number,
            address: 'Should not persist',
          },
          new Date(),
        ),
      ).rejects.toBeInstanceOf(ConflictException);

      expect((await getProfileRow(id)).address).toBe(dto.address);
      expect((await getAccount(id)).m_number).toBe(dto.m_number);
    });

    describe('repository.updateUserAccount', () => {
      test('clears phone_verified_at when the number changes without a new verification', async () => {
        const { id } = await createDriver();
        expect((await getAccount(id)).phone_verified_at).not.toBeNull();

        await repository.updateUserAccount(id, {
          m_number: `+639${digits(9)}`,
        });

        expect((await getAccount(id)).phone_verified_at).toBeNull();
      });

      test('keeps phone_verified_at when the same number is written again', async () => {
        const { id, dto } = await createDriver();

        await repository.updateUserAccount(id, { m_number: dto.m_number });

        expect((await getAccount(id)).phone_verified_at).not.toBeNull();
      });

      test('returns false when there is nothing to update', async () => {
        const { id } = await createDriver();

        await expect(repository.updateUserAccount(id, {})).resolves.toBe(false);
      });
    });
  });

  // -------------------------------------------------------------------
  // Duty status
  // -------------------------------------------------------------------
  describe('duty status', () => {
    test('going on duty sets the shift end, starts tracking and broadcasts', async () => {
      const { id } = await createDriver();
      const before = Date.now();

      const result = await service.setDutyStatus(id, {
        duty_status: DutyStatusEnum.ON_DUTY,
        shift_hours: 8,
      });

      expect(result?.dutyStatus).toBe(DutyStatusEnum.ON_DUTY);
      const shiftEnd = (result?.shiftEndsAt as Date).getTime();
      expect(shiftEnd).toBeGreaterThan(before + 8 * 3600_000 - 60_000);
      expect(shiftEnd).toBeLessThan(Date.now() + 8 * 3600_000 + 60_000);

      const row = await getProfileRow(id);
      expect(row.duty_status).toBe(DutyStatusEnum.ON_DUTY);
      expect(row.shift_ends_at?.getTime()).toBe(shiftEnd);

      expect(mockDistance.startSession).toHaveBeenCalledWith(id);
      await waitFor(() =>
        expect(dutyMessages).toContain(
          JSON.stringify({ userId: id, role: 'driver', status: 'on duty' }),
        ),
      );
    });

    test('going off duty clears the shift end, ends tracking and broadcasts', async () => {
      const { id } = await createDriver();
      await service.setDutyStatus(id, {
        duty_status: DutyStatusEnum.ON_DUTY,
        shift_hours: 4,
      });
      dutyMessages = [];

      const result = await service.setDutyStatus(id, {
        duty_status: DutyStatusEnum.OFF_DUTY,
      });

      expect(result).toEqual({
        dutyStatus: DutyStatusEnum.OFF_DUTY,
        shiftEndsAt: null,
      });
      const row = await getProfileRow(id);
      expect(row.duty_status).toBe(DutyStatusEnum.OFF_DUTY);
      expect(row.shift_ends_at).toBeNull();

      expect(mockDistance.endSession).toHaveBeenCalledWith(id);
      await waitFor(() =>
        expect(dutyMessages).toContain(
          JSON.stringify({ userId: id, role: 'driver', status: 'off duty' }),
        ),
      );
    });

    test('throws NotFoundException for an unknown driver and does not start tracking', async () => {
      await expect(
        service.setDutyStatus(randomUUID(), {
          duty_status: DutyStatusEnum.ON_DUTY,
          shift_hours: 8,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(mockDistance.startSession).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------
  // Password reset
  // -------------------------------------------------------------------
  describe('password reset', () => {
    const NEGATIVE_WAIT_MS = 200;

    describe('requestPasswordResetOtp', () => {
      test('emails the OTP when looked up by email and starts the resend cooldown', async () => {
        const { id, dto } = await createDriver();

        const response = await service.requestPasswordResetOtp({
          email: dto.email.toLowerCase(),
        });

        expect(response.resend_after_seconds).toBe(
          RESET_RESEND_COOLDOWN_SECONDS,
        );
        await waitFor(() =>
          expect(mockEmailOtp.send).toHaveBeenCalledWith(
            dto.email.toLowerCase(),
            RESET_OTP_PURPOSE,
          ),
        );
        const cooldownTtl = await redis.ttl(`pwreset:cooldown:${id}`);
        expect(cooldownTtl).toBeGreaterThan(0);
        expect(cooldownTtl).toBeLessThanOrEqual(RESET_RESEND_COOLDOWN_SECONDS);
        expect(await redis.get(`pwreset:sends:${id}`)).toBe('1');
      });

      test('texts the number when looked up by mobile number', async () => {
        const { dto } = await createDriver();

        await service.requestPasswordResetOtp({ m_number: dto.m_number });

        await waitFor(() =>
          expect(mockSms.sendOtp).toHaveBeenCalledWith(dto.m_number),
        );
        expect(mockEmailOtp.send).not.toHaveBeenCalled();
      });

      test('texts the stored number when looked up by id', async () => {
        const { id, dto } = await createDriver();

        await service.requestPasswordResetOtp({ id });

        await waitFor(() =>
          expect(mockSms.sendOtp).toHaveBeenCalledWith(dto.m_number),
        );
      });

      test('does not send a second code during the cooldown', async () => {
        const { dto } = await createDriver();

        await service.requestPasswordResetOtp({
          email: dto.email.toLowerCase(),
        });
        await waitFor(() => expect(mockEmailOtp.send).toHaveBeenCalledTimes(1));
        await service.requestPasswordResetOtp({
          email: dto.email.toLowerCase(),
        });
        await sleep(NEGATIVE_WAIT_MS);

        expect(mockEmailOtp.send).toHaveBeenCalledTimes(1);
      });

      test('answers identically for unknown accounts but sends nothing', async () => {
        const known = await createDriver();
        const knownResponse = await service.requestPasswordResetOtp({
          email: known.dto.email.toLowerCase(),
        });
        await waitFor(() => expect(mockEmailOtp.send).toHaveBeenCalledTimes(1));
        mockEmailOtp.send.mockClear();

        const unknownResponse = await service.requestPasswordResetOtp({
          email: `nobody-${randomUUID()}@example.test`,
        });
        await sleep(NEGATIVE_WAIT_MS);

        expect(unknownResponse).toEqual(knownResponse);
        expect(mockEmailOtp.send).not.toHaveBeenCalled();
        expect(mockSms.sendOtp).not.toHaveBeenCalled();
      });

      test('sends nothing for accounts without a password (social sign-up)', async () => {
        const email = `social-${randomUUID()}@example.test`;
        mockGoogleVerify.mockResolvedValue({
          provider_id: `google-${randomUUID()}`,
          email,
        });
        await createDriver({
          auth_provider: AuthProviderEnum.GOOGLE,
          password: undefined,
          social_id_token: 'valid-id-token',
        });

        await service.requestPasswordResetOtp({ email });
        await sleep(NEGATIVE_WAIT_MS);

        expect(mockEmailOtp.send).not.toHaveBeenCalled();
      });

      test('sends nothing for soft-deleted accounts', async () => {
        const { id, dto } = await createDriver();
        await softDelete(id);

        await service.requestPasswordResetOtp({
          email: dto.email.toLowerCase(),
        });
        await sleep(NEGATIVE_WAIT_MS);

        expect(mockEmailOtp.send).not.toHaveBeenCalled();
      });

      test('stops sending once the hourly limit is reached', async () => {
        const { id, dto } = await createDriver();
        await redis.set(
          `pwreset:sends:${id}`,
          String(RESET_MAX_SENDS_PER_HOUR),
          'EX',
          3600,
        );

        await service.requestPasswordResetOtp({
          email: dto.email.toLowerCase(),
        });
        await sleep(NEGATIVE_WAIT_MS);

        expect(mockEmailOtp.send).not.toHaveBeenCalled();
        expect(await redis.get(`pwreset:sends:${id}`)).toBe(
          String(RESET_MAX_SENDS_PER_HOUR + 1),
        );
      });

      test('frees the cooldown when delivery fails so the driver can retry', async () => {
        jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        const { id, dto } = await createDriver();
        mockEmailOtp.send.mockRejectedValueOnce(new Error('smtp down'));

        await expect(
          service.requestPasswordResetOtp({ email: dto.email.toLowerCase() }),
        ).resolves.toBeDefined();

        await waitFor(() => expect(mockEmailOtp.send).toHaveBeenCalledTimes(1));
        await sleep(NEGATIVE_WAIT_MS);
        expect(await redis.exists(`pwreset:cooldown:${id}`)).toBe(0);
        jest.restoreAllMocks();
      });
    });

    // -------------------------------------------------------------------
    // Rich data audiences
    // -------------------------------------------------------------------
    describe('rich data audiences', () => {
      const audiencesOf = async (id: string) =>
        (await service.getDriverProfile(id))?.rich_data_audiences;

      test('defaults to responder when omitted at sign-up', async () => {
        const { id } = await createDriver();

        expect(await audiencesOf(id)).toEqual([RichDataAudienceEnum.RESPONDER]);
      });

      test.each([
        [[]],
        [[RichDataAudienceEnum.ALL]],
        [[RichDataAudienceEnum.RESPONDER, RichDataAudienceEnum.PEER]],
      ])('stores %j chosen at sign-up and returns an array', async (chosen) => {
        const { id } = await createDriver({ rich_data_audiences: chosen });

        expect(await audiencesOf(id)).toEqual(chosen);
      });

      test('can be changed, turned off and turned on again', async () => {
        const { id } = await createDriver();

        for (const chosen of [
          [RichDataAudienceEnum.PEER],
          [],
          [RichDataAudienceEnum.ADMIN, RichDataAudienceEnum.RESPONDER],
        ]) {
          const updated = await service.updateProfile(id, {
            rich_data_audiences: chosen,
          });

          expect(updated.rich_data_audiences).toEqual(chosen);
          expect(await audiencesOf(id)).toEqual(chosen);
        }
      });

      test('is left alone by an unrelated update', async () => {
        const { id } = await createDriver({ rich_data_audiences: [] });

        await service.updateProfile(id, { f_name: 'Pedro' });

        expect(await audiencesOf(id)).toEqual([]);
      });

      test('rejects an unknown value and keeps the previous choice', async () => {
        jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => undefined);
        const { id } = await createDriver();

        await expect(
          service.updateProfile(id, {
            rich_data_audiences: ['everyone' as RichDataAudienceEnum],
          }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(await audiencesOf(id)).toEqual([RichDataAudienceEnum.RESPONDER]);
      });
    });

    describe('verifyPasswordResetOtp', () => {
      test('issues a single-use token bound to the driver for 10 minutes', async () => {
        const { id, dto } = await createDriver();
        await redis.set(`pwreset:attempts:${id}`, '2', 'EX', 600);

        const result = await service.verifyPasswordResetOtp({
          email: dto.email.toLowerCase(),
          otp_code: '123456',
        });
        tokenKeys.add(resetTokenKey(result.reset_token));

        expect(result.reset_token).toMatch(/^[a-f0-9]{64}$/);
        expect(await redis.get(resetTokenKey(result.reset_token))).toBe(id);
        const ttl = await redis.ttl(resetTokenKey(result.reset_token));
        expect(ttl).toBeGreaterThan(590);
        expect(ttl).toBeLessThanOrEqual(600);
        expect(await redis.exists(`pwreset:attempts:${id}`)).toBe(0);
      });

      test('rejects a wrong code and counts the attempt', async () => {
        const { id, dto } = await createDriver();
        mockEmailOtp.verify.mockResolvedValue(false);

        await expect(
          service.verifyPasswordResetOtp({
            email: dto.email.toLowerCase(),
            otp_code: '000000',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(await redis.get(`pwreset:attempts:${id}`)).toBe('1');
      });

      test('locks out with 429 after too many wrong attempts, even for a correct code', async () => {
        const { dto } = await createDriver();
        mockEmailOtp.verify.mockResolvedValue(false);
        const identity = { email: dto.email.toLowerCase(), otp_code: '000000' };

        for (let i = 0; i < RESET_MAX_VERIFY_ATTEMPTS; i++) {
          await expect(
            service.verifyPasswordResetOtp(identity),
          ).rejects.toBeInstanceOf(BadRequestException);
        }
        mockEmailOtp.verify.mockResolvedValue(true);

        const error = await service
          .verifyPasswordResetOtp(identity)
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(429);
      });

      test('rejects unknown accounts with a 400', async () => {
        await expect(
          service.verifyPasswordResetOtp({
            email: `nobody-${randomUUID()}@example.test`,
            otp_code: '123456',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    });

    describe('full flow', () => {
      test('request → verify → reset changes the password and burns the token', async () => {
        const { id, dto } = await createDriver({
          password: 'OldStrongPass123!',
        });
        const email = dto.email.toLowerCase();

        await service.requestPasswordResetOtp({ email });
        await waitFor(() => expect(mockEmailOtp.send).toHaveBeenCalledTimes(1));
        const { reset_token } = await service.verifyPasswordResetOtp({
          email,
          otp_code: '123456',
        });
        tokenKeys.add(resetTokenKey(reset_token));

        await service.resetPassword({
          reset_token,
          new_password: 'NewStrongPass123!',
        });

        const { password_hash } = await getAccount(id);
        expect(
          await bcrypt.compare('NewStrongPass123!', password_hash as string),
        ).toBe(true);
        expect(
          await bcrypt.compare('OldStrongPass123!', password_hash as string),
        ).toBe(false);
        expect(await redis.exists(resetTokenKey(reset_token))).toBe(0);

        await expect(
          service.resetPassword({
            reset_token,
            new_password: 'AnotherPass123!',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      test('rejects an unknown reset token', async () => {
        await expect(
          service.resetPassword({
            reset_token: 'f'.repeat(64),
            new_password: 'NewStrongPass123!',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      test('rejects a valid token whose driver has since been deleted', async () => {
        const { id, dto } = await createDriver();
        const { reset_token } = await service.verifyPasswordResetOtp({
          email: dto.email.toLowerCase(),
          otp_code: '123456',
        });
        tokenKeys.add(resetTokenKey(reset_token));
        await softDelete(id);

        await expect(
          service.resetPassword({
            reset_token,
            new_password: 'NewStrongPass123!',
          }),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    });
  });
});
