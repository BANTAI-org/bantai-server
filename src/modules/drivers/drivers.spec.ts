import {
  describe,
  test,
  expect,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseError } from 'pg';
import type { FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import { DriverController } from './drivers.controller';
import { DriverService } from './drivers.service';
import { DriverRepository } from './drivers.repository';
import { CreateDriverDto } from './dto/create-driver.dto';
import {
  PatchDriverProfileDto,
  toDriverProfilePatch,
  toUserAccountPatch,
} from './dto/patch-driver-profile.dto';
import { ChangeDutyDto } from './dto/change-duty-driver.dto';
import { RichDataAudienceEnum } from '../incidents/enums/rich-data-audience.enum';
import { PasswordResetIdentityDto } from './dto/password-reset-identity.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { ResetPasswordDto } from './dto/password-reset.dto';
import { DutyStatusEnum } from './enums/duty-status.enum';
import type { DriverProfileDataRow } from './types/driver-profile-data-row.type';
import type { DriverPasswordTarget } from './types/password-reset-types';
import {
  BCRYPT_ROUNDS,
  HOUR_SECONDS,
  INVALID_CODE_MESSAGE,
  PG_CHECK_VIOLATION,
  PG_DATA_EXCEPTION_CLASS,
  PG_NOT_NULL_VIOLATION,
  PG_UNIQUE_VIOLATION,
  RESET_MAX_SENDS_PER_HOUR,
  RESET_MAX_VERIFY_ATTEMPTS,
  RESET_OTP_PURPOSE,
  RESET_RESEND_COOLDOWN_SECONDS,
} from './util/otp-policey.util';
import {
  EMAIL_OTP_TTL_SECONDS,
  EmailOtpService,
} from '../email/email-otp.service';
import { SmsService } from '../sms/sms.service';
import { AuthService } from '../auth/auth.service';
import { RefreshCookieService } from '../auth/helpers/refresh-cookie.help';
import { IncidentService } from '../incidents/incidents.service';
import { RedisService } from '../redis/redis.service';
import { DistanceService } from '../redis/distance.service';
import type { DistanceSnapshot } from '../redis/distance.service';
import { AuthProviderEnum } from '../responders/enums/auth-provider.enum';
import { ServiceProviderEnum } from '../responders/enums/service-provider.enum';
import { BloodTypeEnum } from '../responders/enums/blood-type.enum';
import { Role } from '../../common/enums/role-enum';

// Mocks referenced from hoisted jest.mock() factories must start with `mock`.
const mockBcryptHash =
  jest.fn<(data: string, rounds: number) => Promise<string>>();
jest.mock('bcrypt', () => ({
  hash: (data: string, rounds: number) => mockBcryptHash(data, rounds),
}));

const mockHaversine = jest.fn<(a: unknown, b: unknown) => number>();
jest.mock('../../common/utils/geo.utils', () => ({
  haversineDistance: (a: unknown, b: unknown) => mockHaversine(a, b),
}));

// ---------------------------------------------------------------------------
// Shared helpers & fixtures
// ---------------------------------------------------------------------------
const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const INCIDENT_ID = '33333333-3333-4333-8333-333333333333';
const RESPONDER_ID = '44444444-4444-4444-8444-444444444444';

const NON_INDEPENDENT_PROVIDER = Object.values(ServiceProviderEnum).find(
  (p) => p !== ServiceProviderEnum.INDEPENDENT,
) as ServiceProviderEnum;

const silenceLogger = () => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
};

const isoYearsAgo = (years: number): string => {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  return d.toISOString().slice(0, 10);
};

/** Lets fire-and-forget promises (void this.dispatchResetOtp(...)) settle. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const makeCreateDto = (
  overrides: Partial<CreateDriverDto> = {},
): CreateDriverDto => ({
  f_name: 'Juan',
  l_name: 'Dela Cruz',
  date_of_birth: '1990-05-20',
  address: '123 Rizal Street, Quezon City',
  m_number: '+639171234567',
  email: 'Juan@Example.com',
  auth_provider: AuthProviderEnum.LOCAL,
  password: 'StrongPass123!',
  service_provider: ServiceProviderEnum.INDEPENDENT,
  license_number: 'A-MT',
  license_expires_at: '2028-08-31',
  years_riding: 8,
  plate_number: 'ABC1234',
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

const profileRow = {
  id: USER_ID,
  f_name: 'Juan',
} as unknown as DriverProfileDataRow;

const makeTarget = (
  overrides: Partial<DriverPasswordTarget> = {},
): DriverPasswordTarget => ({
  id: USER_ID,
  email: 'Driver@Example.com',
  m_number: '+639171234567',
  ...overrides,
});

const tokens = {
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
};

const pgError = (code: string, constraint?: string) =>
  Object.assign(new DatabaseError('pg failure', 0, 'error'), {
    code,
    constraint,
  });

const resetTokenKey = (token: string) =>
  `pwreset:token:${createHash('sha256').update(token).digest('hex')}`;

const ok = undefined as never;

// ---------------------------------------------------------------------------
// DTO validation (run through the same ValidationPipe the controller uses)
// ---------------------------------------------------------------------------
describe('Driver DTOs', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });

  const run = <T>(metatype: new () => T, payload: unknown): Promise<T> =>
    pipe.transform(payload, { type: 'body', metatype }) as Promise<T>;

  const failures = async (
    metatype: new () => unknown,
    payload: unknown,
  ): Promise<string> => {
    try {
      await run(metatype, payload);
      return '';
    } catch (error) {
      if (error instanceof BadRequestException) {
        const { message } = error.getResponse() as {
          message: string | string[];
        };
        return Array.isArray(message) ? message.join(' | ') : message;
      }
      throw error;
    }
  };

  describe('CreateDriverDto', () => {
    test('accepts a valid payload and normalises fields', async () => {
      const dto = await run(
        CreateDriverDto,
        makeCreateDto({
          f_name: '  Juan  ',
          email: '  Juan@Example.COM ',
          plate_number: ' abc1234 ',
          m_name: '   ',
        }),
      );

      expect(dto.f_name).toBe('Juan');
      expect(dto.email).toBe('juan@example.com');
      expect(dto.plate_number).toBe('ABC1234');
      expect(dto.m_name).toBeUndefined();
      expect(dto.emergency_contacts[0]).toMatchObject({ name: 'Maria Santos' });
    });

    test('strips unknown properties (whitelist)', async () => {
      const dto = await run(CreateDriverDto, {
        ...makeCreateDto(),
        role: 'admin',
      });

      expect(dto).not.toHaveProperty('role');
    });

    test('accepts lower-case LTO DL codes', async () => {
      await expect(
        run(CreateDriverDto, makeCreateDto({ license_number: 'b1-at' })),
      ).resolves.toBeDefined();
    });

    test.each([
      ['a name with digits', { f_name: 'Juan1' }, 'f_name may only contain'],
      [
        'a local mobile format',
        { m_number: '09171234567' },
        'm_number must be a valid PH mobile number',
      ],
      [
        'a slashed birth date',
        { date_of_birth: '1990/05/20' },
        'date_of_birth must be YYYY-MM-DD',
      ],
      [
        'an impossible birth date',
        { date_of_birth: '1990-02-31' },
        'date_of_birth',
      ],
      [
        'an old-style license number',
        { license_number: 'N01-23-456789' },
        'license_number must be a valid LTO DL Code',
      ],
      ['negative experience', { years_riding: -1 }, 'years_riding'],
      ['81 years of experience', { years_riding: 81 }, 'years_riding'],
      [
        'no emergency contacts',
        { emergency_contacts: [] },
        'at least 1 emergency contact is required',
      ],
      [
        'four emergency contacts',
        {
          emergency_contacts: Array.from({ length: 4 }, () => ({
            name: 'A',
            relation: 'B',
            number: '+639171234568',
          })),
        },
        'at most 3 emergency contacts are allowed',
      ],
      [
        'a bad emergency contact number',
        { emergency_contacts: [{ name: 'A', relation: 'B', number: '123' }] },
        'contact number must be a valid PH mobile number',
      ],
      [
        'declined data sharing',
        { data_sharing_consent: false },
        'data_sharing_consent must be explicitly true',
      ],
      [
        'a short password',
        { password: 'short' },
        'password must be at least 8 characters',
      ],
    ])('rejects %s', async (_label, overrides, expected) => {
      const message = await failures(CreateDriverDto, makeCreateDto(overrides));

      expect(message).toContain(expected);
    });

    test('requires a password for local auth', async () => {
      const message = await failures(
        CreateDriverDto,
        makeCreateDto({ password: undefined }),
      );

      expect(message).toContain('password');
    });

    test('requires social_id_token for social auth but not a password', async () => {
      const social = makeCreateDto({
        auth_provider: AuthProviderEnum.GOOGLE,
        password: undefined,
      });

      expect(await failures(CreateDriverDto, social)).toContain(
        'social_id_token',
      );
      await expect(
        run(CreateDriverDto, { ...social, social_id_token: 'id-token' }),
      ).resolves.toBeDefined();
    });

    test('requires service_id for non-independent providers only', async () => {
      const message = await failures(
        CreateDriverDto,
        makeCreateDto({ service_provider: NON_INDEPENDENT_PROVIDER }),
      );

      expect(message).toContain('service_id');
      await expect(
        run(
          CreateDriverDto,
          makeCreateDto({
            service_provider: NON_INDEPENDENT_PROVIDER,
            service_id: 'TODA-1024',
          }),
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('PatchDriverProfileDto', () => {
    test('accepts an empty body', async () => {
      const dto = await run(PatchDriverProfileDto, {});

      expect(Object.values(dto).every((value) => value === undefined)).toBe(
        true,
      );
    });

    test('normalises plate numbers and blanks nullable strings to null', async () => {
      const dto = await run(PatchDriverProfileDto, {
        plate_number: ' xyz987 ',
        m_name: '  ',
        service_id: '',
        avatar_url: '   ',
      });

      expect(dto.plate_number).toBe('XYZ987');
      expect(dto.m_name).toBeNull();
      expect(dto.service_id).toBeNull();
      expect(dto.avatar_url).toBeNull();
    });

    test('lets nullable columns be cleared with an explicit null', async () => {
      const dto = await run(PatchDriverProfileDto, {
        m_name: null,
        fleet_operator_id: null,
      });

      expect(dto.m_name).toBeNull();
      expect(dto.fleet_operator_id).toBeNull();
    });

    test.each([
      ['address', 'address must be a string'],
      ['plate_number', 'plate_number must be a string'],
      ['f_name', 'f_name must be a string'],
      ['emergency_contacts', 'emergency_contacts must be an array'],
    ])(
      'rejects an explicit null for NOT NULL column %s',
      async (field, expected) => {
        const message = await failures(PatchDriverProfileDto, {
          [field]: null,
        });

        expect(message).toContain(expected);
      },
    );

    test('rejects a null m_number', async () => {
      const message = await failures(PatchDriverProfileDto, { m_number: null });

      expect(message).toContain('m_number must be in the format');
    });

    test('requires a 6-digit otp_code whenever m_number is sent', async () => {
      expect(
        await failures(PatchDriverProfileDto, { m_number: '+639171234567' }),
      ).toContain('otp_code must be a 6-digit code');
      expect(
        await failures(PatchDriverProfileDto, {
          m_number: '+639171234567',
          otp_code: '12ab56',
        }),
      ).toContain('otp_code must be a 6-digit code');
      await expect(
        run(PatchDriverProfileDto, {
          m_number: '+639171234567',
          otp_code: '123456',
        }),
      ).resolves.toBeDefined();
    });

    test.each([
      [
        'an empty contacts list',
        { emergency_contacts: [] },
        'at least 1 emergency contact is required',
      ],
      ['81 years riding', { years_riding: 81 }, 'years_riding'],
      ['a non-integer years_riding', { years_riding: 1.5 }, 'years_riding'],
      [
        'a bad birth date',
        { date_of_birth: '20-05-1990' },
        'date_of_birth must be YYYY-MM-DD',
      ],
      ['a bad blood type', { blood_type: 'ZZ' }, 'blood_type'],
      ['a name with digits', { l_name: 'Cruz9' }, 'l_name may only contain'],
    ])('rejects %s', async (_label, payload, expected) => {
      expect(await failures(PatchDriverProfileDto, payload)).toContain(
        expected,
      );
    });

    test('toUserAccountPatch / toDriverProfilePatch split the dto by table', async () => {
      const dto = await run(PatchDriverProfileDto, {
        f_name: 'Pedro',
        avatar_url: 'users/1/avatar.jpg',
        address: 'New address',
        years_riding: 3,
        otp_code: '123456',
      });

      expect(toUserAccountPatch(dto)).toMatchObject({
        f_name: 'Pedro',
        avatar_url: 'users/1/avatar.jpg',
      });
      expect(toUserAccountPatch(dto)).not.toHaveProperty('address');
      expect(toDriverProfilePatch(dto)).toMatchObject({
        address: 'New address',
        years_riding: 3,
      });
      expect(toDriverProfilePatch(dto)).not.toHaveProperty('f_name');
      expect(toDriverProfilePatch(dto)).not.toHaveProperty('otp_code');
    });
  });

  describe('ChangeDutyDto', () => {
    test('requires shift_hours when going on duty', async () => {
      expect(
        await failures(ChangeDutyDto, { duty_status: DutyStatusEnum.ON_DUTY }),
      ).toContain('shift_hours');
    });

    test.each([1, 8, 18])(
      'accepts %i shift hours when going on duty',
      async (hours) => {
        await expect(
          run(ChangeDutyDto, {
            duty_status: DutyStatusEnum.ON_DUTY,
            shift_hours: hours,
          }),
        ).resolves.toBeDefined();
      },
    );

    test.each([0, 19, 1.5])('rejects %s shift hours', async (hours) => {
      expect(
        await failures(ChangeDutyDto, {
          duty_status: DutyStatusEnum.ON_DUTY,
          shift_hours: hours,
        }),
      ).toContain('shift_hours');
    });

    test('does not require shift_hours when going off duty', async () => {
      await expect(
        run(ChangeDutyDto, { duty_status: DutyStatusEnum.OFF_DUTY }),
      ).resolves.toBeDefined();
    });

    test('rejects an unknown duty status', async () => {
      expect(
        await failures(ChangeDutyDto, { duty_status: 'napping' }),
      ).toContain('duty_status');
    });
  });

  describe('password reset DTOs', () => {
    test('PasswordResetIdentityDto lower-cases the email and allows any single identity', async () => {
      const dto = await run(PasswordResetIdentityDto, {
        email: ' Driver@Example.COM ',
      });

      expect(dto.email).toBe('driver@example.com');
    });

    test.each([
      ['a non-UUID id', { id: 'abc' }, 'id'],
      ['an invalid email', { email: 'not-an-email' }, 'email'],
      [
        'a non-PH mobile number',
        { m_number: '+14155550123' },
        'm_number must be a valid PH mobile number',
      ],
    ])(
      'PasswordResetIdentityDto rejects %s',
      async (_label, payload, expected) => {
        expect(await failures(PasswordResetIdentityDto, payload)).toContain(
          expected,
        );
      },
    );

    test('VerifyOtpDto requires a 6-digit code', async () => {
      expect(
        await failures(VerifyOtpDto, { email: 'a@b.com', otp_code: 'abc123' }),
      ).toContain('otp_code must be a 6-digit code');
      await expect(
        run(VerifyOtpDto, { email: 'a@b.com', otp_code: '123456' }),
      ).resolves.toBeDefined();
    });

    test('ResetPasswordDto validates the token format and password policy', async () => {
      const token = 'a'.repeat(64);

      expect(
        await failures(ResetPasswordDto, {
          reset_token: 'short',
          new_password: 'StrongPass123!',
        }),
      ).toContain('reset_token is invalid');
      expect(
        await failures(ResetPasswordDto, {
          reset_token: token,
          new_password: 'weak',
        }),
      ).not.toBe('');
      await expect(
        run(ResetPasswordDto, {
          reset_token: token,
          new_password: 'StrongPass123!',
        }),
      ).resolves.toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------
// DriverService
// ---------------------------------------------------------------------------
describe('DriverService', () => {
  type IncrFn = (key: string) => RedisChain;
  type ExpireFn = (key: string, ttl: number, mode: string) => RedisChain;
  type ExecFn = () => Promise<Array<[Error | null, unknown]> | null>;
  interface RedisChain {
    incr: jest.Mock<IncrFn>;
    expire: jest.Mock<ExpireFn>;
    exec: jest.Mock<ExecFn>;
  }

  let service: DriverService;
  let chain: RedisChain;
  let repo: {
    createDriverAccount: jest.Mock<DriverRepository['createDriverAccount']>;
    findProfileById: jest.Mock<DriverRepository['findProfileById']>;
    patchDriverComposite: jest.Mock<DriverRepository['patchDriverComposite']>;
    findDriverForPasswordReset: jest.Mock<
      DriverRepository['findDriverForPasswordReset']
    >;
    resetPasswordAndRevokeSessions: jest.Mock<
      DriverRepository['resetPasswordAndRevokeSessions']
    >;
    setDuty: jest.Mock<DriverRepository['setDuty']>;
  };
  let verifiers: {
    [K in AuthProviderEnum.GOOGLE | AuthProviderEnum.APPLE]: {
      verify: jest.Mock<
        (idToken: string) => Promise<{ provider_id: string; email: string }>
      >;
    };
  };
  let sms: {
    sendOtp: jest.Mock<SmsService['sendOtp']>;
    verifyOtp: jest.Mock<SmsService['verifyOtp']>;
  };
  let emailOtp: {
    send: jest.Mock<EmailOtpService['send']>;
    verify: jest.Mock<EmailOtpService['verify']>;
  };
  let redis: {
    set: jest.Mock<(...args: unknown[]) => Promise<string | null>>;
    del: jest.Mock<(...keys: string[]) => Promise<number>>;
    getdel: jest.Mock<(key: string) => Promise<string | null>>;
    publish: jest.Mock<(channel: string, message: string) => Promise<number>>;
    multi: jest.Mock<() => RedisChain>;
  };
  let auth: { generateTokens: jest.Mock<AuthService['generateTokens']> };
  let distance: {
    startSession: jest.Mock<DistanceService['startSession']>;
    endSession: jest.Mock<DistanceService['endSession']>;
  };

  const setCounter = (count: number) =>
    chain.exec.mockResolvedValue([
      [null, count],
      [null, 1],
    ]);

  beforeEach(() => {
    silenceLogger();

    chain = {} as RedisChain;
    chain.incr = jest.fn<IncrFn>(() => chain);
    chain.expire = jest.fn<ExpireFn>(() => chain);
    chain.exec = jest.fn<ExecFn>();
    setCounter(1);

    repo = {
      createDriverAccount: jest
        .fn<DriverRepository['createDriverAccount']>()
        .mockResolvedValue({ id: USER_ID }),
      findProfileById: jest.fn<DriverRepository['findProfileById']>(),
      patchDriverComposite: jest
        .fn<DriverRepository['patchDriverComposite']>()
        .mockResolvedValue(profileRow),
      findDriverForPasswordReset:
        jest.fn<DriverRepository['findDriverForPasswordReset']>(),
      resetPasswordAndRevokeSessions: jest
        .fn<DriverRepository['resetPasswordAndRevokeSessions']>()
        .mockResolvedValue(true),
      setDuty: jest.fn<DriverRepository['setDuty']>(),
    };
    verifiers = {
      [AuthProviderEnum.GOOGLE]: { verify: jest.fn() },
      [AuthProviderEnum.APPLE]: { verify: jest.fn() },
    };
    sms = {
      sendOtp: jest.fn<SmsService['sendOtp']>().mockResolvedValue(ok),
      verifyOtp: jest.fn<SmsService['verifyOtp']>().mockResolvedValue(ok),
    };
    emailOtp = {
      send: jest.fn<EmailOtpService['send']>().mockResolvedValue(ok),
      verify: jest.fn<EmailOtpService['verify']>().mockResolvedValue(true),
    };
    redis = {
      set: jest
        .fn<(...args: unknown[]) => Promise<string | null>>()
        .mockResolvedValue('OK'),
      del: jest
        .fn<(...keys: string[]) => Promise<number>>()
        .mockResolvedValue(1),
      getdel: jest.fn<(key: string) => Promise<string | null>>(),
      publish: jest
        .fn<(channel: string, message: string) => Promise<number>>()
        .mockResolvedValue(1),
      multi: jest.fn<() => RedisChain>(() => chain),
    };
    auth = {
      generateTokens: jest
        .fn<AuthService['generateTokens']>()
        .mockResolvedValue(tokens),
    };
    distance = {
      startSession: jest
        .fn<DistanceService['startSession']>()
        .mockResolvedValue(ok),
      endSession: jest
        .fn<DistanceService['endSession']>()
        .mockResolvedValue(ok),
    };
    mockBcryptHash.mockReset().mockResolvedValue('hashed-pw');

    service = new DriverService(
      repo as unknown as DriverRepository,
      verifiers,
      sms as unknown as SmsService,
      emailOtp as unknown as EmailOtpService,
      redis as unknown as Redis,
      auth as unknown as AuthService,
      distance as unknown as DistanceService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // -------------------------------------------------------------------
  describe('createDriver', () => {
    const verifiedAt = new Date('2026-12-11T00:00:00.000Z');

    test('rejects a birth date in the future', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({ date_of_birth: '2999-01-01' }),
          verifiedAt,
        ),
      ).rejects.toThrow('date_of_birth must be in the past');
      expect(repo.createDriverAccount).not.toHaveBeenCalled();
    });

    test('rejects drivers under 18', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({ date_of_birth: isoYearsAgo(10) }),
          verifiedAt,
        ),
      ).rejects.toThrow('Driver must be at least 18 years old to register.');
    });

    test('accepts adults', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({ date_of_birth: isoYearsAgo(30) }),
          verifiedAt,
        ),
      ).resolves.toEqual({ id: USER_ID });
    });

    test('requires service_id for non-independent providers', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({
            service_provider: NON_INDEPENDENT_PROVIDER,
            service_id: undefined,
          }),
          verifiedAt,
        ),
      ).rejects.toThrow(
        `service_id is required when service provider is ${NON_INDEPENDENT_PROVIDER}`,
      );
    });

    test('hashes the password for local sign-up and builds the account and profile rows', async () => {
      const dto = makeCreateDto();

      const result = await service.createDriver(dto, verifiedAt);

      expect(result).toEqual({ id: USER_ID });
      expect(mockBcryptHash).toHaveBeenCalledWith(
        'StrongPass123!',
        BCRYPT_ROUNDS,
      );
      expect(repo.createDriverAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          f_name: 'Juan',
          l_name: 'Dela Cruz',
          m_name: null,
          m_number: dto.m_number,
          email: 'juan@example.com',
          auth_provider: AuthProviderEnum.LOCAL,
          provider_id: null,
          password_hash: 'hashed-pw',
          email_verified_at: null,
          phone_verified_at: verifiedAt,
        }),
        expect.objectContaining({
          service_provider: ServiceProviderEnum.INDEPENDENT,
          service_id: null,
          fleet_operator_id: null,
          plate_number: 'ABC1234',
          emergency_contacts: dto.emergency_contacts,
          data_sharing_consented_at: expect.any(Date),
        }),
      );
    });

    test('drops service_id for independent riders even if one is sent', async () => {
      await service.createDriver(
        makeCreateDto({ service_id: 'SHOULD-BE-IGNORED' }),
        verifiedAt,
      );

      expect(repo.createDriverAccount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ service_id: null }),
      );
    });

    test('keeps service_id and fleet_operator_id for non-independent providers', async () => {
      await service.createDriver(
        makeCreateDto({
          service_provider: NON_INDEPENDENT_PROVIDER,
          service_id: 'TODA-1024',
          fleet_operator_id: 'FLEET-204',
        }),
        verifiedAt,
      );

      expect(repo.createDriverAccount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          service_id: 'TODA-1024',
          fleet_operator_id: 'FLEET-204',
        }),
      );
    });

    test.each([[undefined], [[]], [[RichDataAudienceEnum.PEER]]])(
      'passes the audience choice %j to the profile row',
      async (chosen) => {
        await service.createDriver(
          makeCreateDto({ rich_data_audiences: chosen }),
          verifiedAt,
        );

        const [, profileData] = repo.createDriverAccount.mock.calls[0];
        expect(profileData.rich_data_audiences).toEqual(chosen);
      },
    );

    test('requires a password for local sign-up', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({ password: undefined }),
          verifiedAt,
        ),
      ).rejects.toThrow('Password is required');
    });

    test('verifies a Google token and stores the provider identity', async () => {
      verifiers[AuthProviderEnum.GOOGLE].verify.mockResolvedValue({
        provider_id: 'google-sub-1',
        email: '  Juan.Social@Example.com ',
      });

      await service.createDriver(
        makeCreateDto({
          auth_provider: AuthProviderEnum.GOOGLE,
          password: undefined,
          social_id_token: 'id-token',
        }),
        verifiedAt,
      );

      expect(verifiers[AuthProviderEnum.GOOGLE].verify).toHaveBeenCalledWith(
        'id-token',
      );
      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(repo.createDriverAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'juan.social@example.com',
          auth_provider: AuthProviderEnum.GOOGLE,
          provider_id: 'google-sub-1',
          password_hash: null,
          email_verified_at: expect.any(Date),
        }),
        expect.anything(),
      );
    });

    test('requires social_id_token for social sign-up', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({
            auth_provider: AuthProviderEnum.GOOGLE,
            social_id_token: undefined,
          }),
          verifiedAt,
        ),
      ).rejects.toThrow('social_id_token is required');
    });

    test.each([
      ['Google', AuthProviderEnum.GOOGLE],
      ['Apple', AuthProviderEnum.APPLE],
    ])(
      'maps a failing %s verifier to UnauthorizedException',
      async (_label, provider) => {
        verifiers[
          provider as AuthProviderEnum.GOOGLE | AuthProviderEnum.APPLE
        ].verify.mockRejectedValue(new Error('token expired'));

        await expect(
          service.createDriver(
            makeCreateDto({ auth_provider: provider, social_id_token: 'bad' }),
            verifiedAt,
          ),
        ).rejects.toThrow(
          new UnauthorizedException('Invalid or expired sign-in token'),
        );
        expect(repo.createDriverAccount).not.toHaveBeenCalled();
      },
    );

    test('rejects unsupported providers', async () => {
      await expect(
        service.createDriver(
          makeCreateDto({ auth_provider: 'myspace' as AuthProviderEnum }),
          verifiedAt,
        ),
      ).rejects.toThrow('Unsupported auth provider');
    });

    describe('database error mapping', () => {
      test.each([
        ['users_m_number_key', 'Mobile number is already registered'],
        ['user_account_email_key', 'Email address is already registered'],
        [
          'd_profile_license_number_key',
          'License number is already registered',
        ],
        [
          'user_identity_provider_key',
          'This social account is already registered',
        ],
        [
          'some_other_constraint',
          'An account with these details already exists',
        ],
      ])(
        'maps unique violation on %s to ConflictException',
        async (constraint, message) => {
          repo.createDriverAccount.mockRejectedValue(
            pgError(PG_UNIQUE_VIOLATION, constraint),
          );

          await expect(
            service.createDriver(makeCreateDto(), verifiedAt),
          ).rejects.toThrow(new ConflictException(message));
        },
      );

      test.each([
        ['a check violation', PG_CHECK_VIOLATION],
        ['a not-null violation', PG_NOT_NULL_VIOLATION],
        ['a data exception', `${PG_DATA_EXCEPTION_CLASS}001`],
      ])('maps %s to BadRequestException', async (_label, code) => {
        repo.createDriverAccount.mockRejectedValue(pgError(code, 'some_check'));

        await expect(
          service.createDriver(makeCreateDto(), verifiedAt),
        ).rejects.toThrow(new BadRequestException('Submitted data is invalid'));
      });

      test('maps unknown postgres errors to a generic InternalServerErrorException', async () => {
        repo.createDriverAccount.mockRejectedValue(pgError('XX000'));

        await expect(
          service.createDriver(makeCreateDto(), verifiedAt),
        ).rejects.toBeInstanceOf(InternalServerErrorException);
      });

      test('maps non-postgres errors to InternalServerErrorException', async () => {
        repo.createDriverAccount.mockRejectedValue(
          new Error('connection reset'),
        );

        await expect(
          service.createDriver(makeCreateDto(), verifiedAt),
        ).rejects.toBeInstanceOf(InternalServerErrorException);
      });
    });
  });

  // -------------------------------------------------------------------
  describe('registerDriver', () => {
    const verifiedAt = new Date();

    test('creates the driver and signs them in', async () => {
      const result = await service.registerDriver(makeCreateDto(), verifiedAt);

      expect(auth.generateTokens).toHaveBeenCalledWith(
        USER_ID,
        Role.DRIVER,
        null,
      );
      expect(result).toEqual({ id: USER_ID, ...tokens });
    });

    test('does not sign in when account creation fails', async () => {
      repo.createDriverAccount.mockRejectedValue(
        pgError(PG_UNIQUE_VIOLATION, 'email'),
      );

      await expect(
        service.registerDriver(makeCreateDto(), verifiedAt),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(auth.generateTokens).not.toHaveBeenCalled();
    });

    test('tells the driver their account exists when token generation fails', async () => {
      auth.generateTokens.mockRejectedValue(new Error('jwt down'));

      await expect(
        service.registerDriver(makeCreateDto(), verifiedAt),
      ).rejects.toThrow(
        new InternalServerErrorException(
          'Your account was created, but we could not sign you in. Please sign in.',
        ),
      );
    });
  });

  // -------------------------------------------------------------------
  describe('updateProfile', () => {
    test('rejects an empty patch', async () => {
      await expect(service.updateProfile(USER_ID, {})).rejects.toThrow(
        'No fields provided to update',
      );
      expect(repo.patchDriverComposite).not.toHaveBeenCalled();
    });

    test('treats an empty audience list as a change', async () => {
      await service.updateProfile(USER_ID, { rich_data_audiences: [] });

      expect(repo.patchDriverComposite).toHaveBeenCalledWith(
        USER_ID,
        expect.anything(),
        expect.objectContaining({ rich_data_audiences: [] }),
      );
    });

    test('splits the dto into account and profile patches and returns the updated row', async () => {
      const result = await service.updateProfile(USER_ID, {
        f_name: 'Pedro',
        address: 'New address',
      });

      expect(repo.patchDriverComposite).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({ f_name: 'Pedro' }),
        expect.objectContaining({ address: 'New address' }),
      );
      expect(result).toBe(profileRow);
    });

    test('requires a verification timestamp when the mobile number changes', async () => {
      await expect(
        service.updateProfile(USER_ID, {
          m_number: '+639171234567',
        }),
      ).rejects.toThrow(
        'A new mobile number must be verified with an OTP code',
      );
      expect(repo.patchDriverComposite).not.toHaveBeenCalled();
    });

    test('stamps phone_verified_at when the mobile number changes', async () => {
      const verifiedAt = new Date('2026-12-11T01:00:00.000Z');

      await service.updateProfile(
        USER_ID,
        { m_number: '+639171234567' },
        verifiedAt,
      );

      expect(repo.patchDriverComposite).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({
          m_number: '+639171234567',
          phone_verified_at: verifiedAt,
        }),
        expect.anything(),
      );
    });

    test('does not touch phone_verified_at when the mobile number is unchanged', async () => {
      await service.updateProfile(USER_ID, { f_name: 'Pedro' }, new Date());

      const [, accountPatch] = repo.patchDriverComposite.mock.calls[0];
      expect(accountPatch.phone_verified_at).toBeUndefined();
    });

    test('rejects a future birth date', async () => {
      await expect(
        service.updateProfile(USER_ID, {
          date_of_birth: '2999-01-01',
        }),
      ).rejects.toThrow('date_of_birth must be in the past');
    });

    test('rejects a birth date that makes the driver under 18', async () => {
      await expect(
        service.updateProfile(USER_ID, {
          date_of_birth: isoYearsAgo(10),
        }),
      ).rejects.toThrow('Driver must be at least 18 years old.');
    });

    test('clears service_id when switching to independent', async () => {
      await service.updateProfile(USER_ID, {
        service_provider: ServiceProviderEnum.INDEPENDENT,
        service_id: 'STALE-ID',
      });

      expect(repo.patchDriverComposite).toHaveBeenCalledWith(
        USER_ID,
        expect.anything(),
        expect.objectContaining({ service_id: null }),
      );
    });

    test('throws NotFoundException when the driver does not exist', async () => {
      repo.patchDriverComposite.mockResolvedValue(null);

      await expect(
        service.updateProfile(USER_ID, {
          f_name: 'Pedro',
        }),
      ).rejects.toThrow(new NotFoundException('Driver account not found'));
    });

    test('maps database conflicts', async () => {
      repo.patchDriverComposite.mockRejectedValue(
        pgError(PG_UNIQUE_VIOLATION, 'users_m_number_key'),
      );

      await expect(
        service.updateProfile(USER_ID, {
          f_name: 'Pedro',
        }),
      ).rejects.toThrow(
        new ConflictException('Mobile number is already registered'),
      );
    });
  });

  // -------------------------------------------------------------------
  describe('requestPasswordResetOtp', () => {
    const expectedResponse = {
      expires_in_seconds: EMAIL_OTP_TTL_SECONDS,
      resend_after_seconds: RESET_RESEND_COOLDOWN_SECONDS,
    };

    test.each([
      ['nothing', {}],
      ['two identities', { email: 'a@b.com', m_number: '+639171234567' }],
      [
        'three identities',
        { id: USER_ID, email: 'a@b.com', m_number: '+639171234567' },
      ],
    ])('requires exactly one identity (%s)', async (_label, dto) => {
      await expect(
        service.requestPasswordResetOtp(dto as PasswordResetIdentityDto),
      ).rejects.toThrow('Provide exactly one of id, email or m_number.');
      expect(repo.findDriverForPasswordReset).not.toHaveBeenCalled();
    });

    test('returns the same response without sending anything for unknown accounts', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(null);

      const result = await service.requestPasswordResetOtp({
        email: 'nobody@example.com',
      });
      await flush();

      expect(result).toEqual(expectedResponse);
      expect(sms.sendOtp).not.toHaveBeenCalled();
      expect(emailOtp.send).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
    });

    test('looks the driver up by the single identity provided', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(null);

      await service.requestPasswordResetOtp({ m_number: '+639171234567' });

      expect(repo.findDriverForPasswordReset).toHaveBeenCalledWith({
        kind: 'm_number',
        value: '+639171234567',
      });
    });

    test('emails the OTP (lower-cased address) when the driver was found by email', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      const result = await service.requestPasswordResetOtp({
        email: 'driver@example.com',
      });
      await flush();

      expect(result).toEqual(expectedResponse);
      expect(emailOtp.send).toHaveBeenCalledWith(
        'driver@example.com',
        RESET_OTP_PURPOSE,
      );
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    test('sends an SMS to the number provided when found by m_number', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      await service.requestPasswordResetOtp({ m_number: '+639171234567' });
      await flush();

      expect(sms.sendOtp).toHaveBeenCalledWith('+639171234567');
      expect(emailOtp.send).not.toHaveBeenCalled();
    });

    test('prefers SMS to the stored number when found by id', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(
        makeTarget({ m_number: '+639179999999' }),
      );

      await service.requestPasswordResetOtp({ id: USER_ID });
      await flush();

      expect(sms.sendOtp).toHaveBeenCalledWith('+639179999999');
    });

    test('falls back to email when found by id and no number is stored', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(
        makeTarget({ m_number: null }),
      );

      await service.requestPasswordResetOtp({ id: USER_ID });
      await flush();

      expect(emailOtp.send).toHaveBeenCalledWith(
        'driver@example.com',
        RESET_OTP_PURPOSE,
      );
    });

    test('claims the resend cooldown, counts the send and clears old attempts', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      await service.requestPasswordResetOtp({ email: 'driver@example.com' });
      await flush();

      expect(redis.set).toHaveBeenCalledWith(
        `pwreset:cooldown:${USER_ID}`,
        '1',
        'EX',
        RESET_RESEND_COOLDOWN_SECONDS,
        'NX',
      );
      expect(chain.incr).toHaveBeenCalledWith(`pwreset:sends:${USER_ID}`);
      expect(chain.expire).toHaveBeenCalledWith(
        `pwreset:sends:${USER_ID}`,
        HOUR_SECONDS,
        'NX',
      );
      expect(redis.del).toHaveBeenCalledWith(`pwreset:attempts:${USER_ID}`);
    });

    test('sends nothing while the resend cooldown is active', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      redis.set.mockResolvedValue(null);

      const result = await service.requestPasswordResetOtp({
        email: 'driver@example.com',
      });
      await flush();

      expect(result).toEqual(expectedResponse);
      expect(chain.incr).not.toHaveBeenCalled();
      expect(emailOtp.send).not.toHaveBeenCalled();
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    test('sends nothing once the hourly send limit is exceeded', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      setCounter(RESET_MAX_SENDS_PER_HOUR + 1);

      await service.requestPasswordResetOtp({ email: 'driver@example.com' });
      await flush();

      expect(emailOtp.send).not.toHaveBeenCalled();
    });

    test('still sends when exactly at the hourly limit', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      setCounter(RESET_MAX_SENDS_PER_HOUR);

      await service.requestPasswordResetOtp({ email: 'driver@example.com' });
      await flush();

      expect(emailOtp.send).toHaveBeenCalledTimes(1);
    });

    test('releases the cooldown and still resolves when delivery fails', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      emailOtp.send.mockRejectedValue(new Error('smtp down'));

      await expect(
        service.requestPasswordResetOtp({ email: 'driver@example.com' }),
      ).resolves.toEqual(expectedResponse);
      await flush();

      expect(redis.del).toHaveBeenCalledWith(`pwreset:cooldown:${USER_ID}`);
      expect(redis.del).not.toHaveBeenCalledWith(`pwreset:attempts:${USER_ID}`);
    });

    test('maps a lookup database failure to InternalServerErrorException', async () => {
      repo.findDriverForPasswordReset.mockRejectedValue(new Error('db down'));

      await expect(
        service.requestPasswordResetOtp({ email: 'driver@example.com' }),
      ).rejects.toBeInstanceOf(InternalServerErrorException);
    });
  });

  // -------------------------------------------------------------------
  describe('verifyPasswordResetOtp', () => {
    const verifyDto = (overrides: Partial<VerifyOtpDto> = {}) =>
      ({
        email: 'driver@example.com',
        otp_code: '123456',
        ...overrides,
      }) as VerifyOtpDto;

    test('requires exactly one identity', async () => {
      await expect(
        service.verifyPasswordResetOtp({ otp_code: '123456' }),
      ).rejects.toThrow('Provide exactly one of id, email or m_number.');
    });

    test('rejects unknown accounts with the generic invalid-code message', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(null);

      await expect(service.verifyPasswordResetOtp(verifyDto())).rejects.toThrow(
        INVALID_CODE_MESSAGE,
      );
      expect(chain.incr).not.toHaveBeenCalled();
    });

    test('throws 429 without checking the code once attempts are exhausted', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      setCounter(RESET_MAX_VERIFY_ATTEMPTS + 1);

      const error = await service
        .verifyPasswordResetOtp(verifyDto())
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(429);
      expect(emailOtp.verify).not.toHaveBeenCalled();
      expect(sms.verifyOtp).not.toHaveBeenCalled();
    });

    test('still verifies when exactly at the attempt limit', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      setCounter(RESET_MAX_VERIFY_ATTEMPTS);

      await expect(
        service.verifyPasswordResetOtp(verifyDto()),
      ).resolves.toBeDefined();
    });

    test('counts attempts against the driver for the OTP lifetime', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      await service.verifyPasswordResetOtp(verifyDto());

      expect(chain.incr).toHaveBeenCalledWith(`pwreset:attempts:${USER_ID}`);
      expect(chain.expire).toHaveBeenCalledWith(
        `pwreset:attempts:${USER_ID}`,
        EMAIL_OTP_TTL_SECONDS,
        'NX',
      );
    });

    test('fails the whole request if the redis counter fails', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      chain.exec.mockResolvedValue(null);

      await expect(service.verifyPasswordResetOtp(verifyDto())).rejects.toThrow(
        'Redis counter failed',
      );
    });

    test('verifies email codes against the email OTP service', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      await service.verifyPasswordResetOtp(verifyDto());

      expect(emailOtp.verify).toHaveBeenCalledWith(
        'driver@example.com',
        RESET_OTP_PURPOSE,
        '123456',
      );
      expect(sms.verifyOtp).not.toHaveBeenCalled();
    });

    test('rejects an invalid email code', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      emailOtp.verify.mockResolvedValue(false);

      await expect(service.verifyPasswordResetOtp(verifyDto())).rejects.toThrow(
        INVALID_CODE_MESSAGE,
      );
      expect(redis.set).not.toHaveBeenCalled();
    });

    test('verifies SMS codes against the SMS service', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      await service.verifyPasswordResetOtp({
        m_number: '+639171234567',
        otp_code: '654321',
      });

      expect(sms.verifyOtp).toHaveBeenCalledWith('+639171234567', '654321');
      expect(emailOtp.verify).not.toHaveBeenCalled();
    });

    test('propagates SMS verification failures', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());
      sms.verifyOtp.mockRejectedValue(
        new BadRequestException(INVALID_CODE_MESSAGE),
      );

      await expect(
        service.verifyPasswordResetOtp({
          m_number: '+639171234567',
          otp_code: '000000',
        }),
      ).rejects.toThrow(INVALID_CODE_MESSAGE);
      expect(redis.set).not.toHaveBeenCalled();
    });

    test('issues a single-use reset token stored as a hash for 10 minutes', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      const result = await service.verifyPasswordResetOtp(verifyDto());

      expect(result.reset_token).toMatch(/^[a-f0-9]{64}$/);
      expect(result.expires_in_seconds).toBe(600);
      expect(redis.set).toHaveBeenCalledWith(
        resetTokenKey(result.reset_token),
        USER_ID,
        'EX',
        600,
      );
      expect(redis.del).toHaveBeenCalledWith(`pwreset:attempts:${USER_ID}`);
    });

    test('issues a different token every time', async () => {
      repo.findDriverForPasswordReset.mockResolvedValue(makeTarget());

      const a = await service.verifyPasswordResetOtp(verifyDto());
      const b = await service.verifyPasswordResetOtp(verifyDto());

      expect(a.reset_token).not.toBe(b.reset_token);
    });
  });

  // -------------------------------------------------------------------
  describe('resetPassword', () => {
    const token = 'a'.repeat(64);
    const dto = {
      reset_token: token,
      new_password: 'NewStrongPass123!',
    };
    const expiredMessage =
      'Your reset token has expired. Please request a new one.';

    test('consumes the token atomically (GETDEL on the hashed key)', async () => {
      redis.getdel.mockResolvedValue(USER_ID);

      await service.resetPassword(dto);

      expect(redis.getdel).toHaveBeenCalledWith(resetTokenKey(token));
    });

    test('rejects an unknown, used or expired token', async () => {
      redis.getdel.mockResolvedValue(null);

      await expect(service.resetPassword(dto)).rejects.toThrow(expiredMessage);
      expect(mockBcryptHash).not.toHaveBeenCalled();
      expect(repo.resetPasswordAndRevokeSessions).not.toHaveBeenCalled();
    });

    test('hashes the new password and updates the driver (revoking sessions)', async () => {
      redis.getdel.mockResolvedValue(USER_ID);

      await expect(service.resetPassword(dto)).resolves.toBeUndefined();

      expect(mockBcryptHash).toHaveBeenCalledWith(
        'NewStrongPass123!',
        BCRYPT_ROUNDS,
      );
      expect(repo.resetPasswordAndRevokeSessions).toHaveBeenCalledWith(
        USER_ID,
        'hashed-pw',
      );
    });

    test('rejects when the driver no longer exists', async () => {
      redis.getdel.mockResolvedValue(USER_ID);
      repo.resetPasswordAndRevokeSessions.mockResolvedValue(false);

      await expect(service.resetPassword(dto)).rejects.toThrow(expiredMessage);
    });

    test('maps database failures', async () => {
      redis.getdel.mockResolvedValue(USER_ID);
      repo.resetPasswordAndRevokeSessions.mockRejectedValue(
        new Error('db down'),
      );

      await expect(service.resetPassword(dto)).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );
    });
  });

  // -------------------------------------------------------------------
  describe('getDriverProfile', () => {
    test('returns the profile', async () => {
      repo.findProfileById.mockResolvedValue(profileRow);

      await expect(service.getDriverProfile(USER_ID)).resolves.toBe(profileRow);
      expect(repo.findProfileById).toHaveBeenCalledWith(USER_ID);
    });

    test('returns null when there is none', async () => {
      repo.findProfileById.mockResolvedValue(null);

      await expect(service.getDriverProfile(USER_ID)).resolves.toBeNull();
    });
  });

  // -------------------------------------------------------------------
  describe('setDutyStatus', () => {
    const onDuty = {
      dutyStatus: DutyStatusEnum.ON_DUTY,
      shiftEndsAt: new Date('2026-12-11T16:00:00.000Z'),
    };
    const offDuty = { dutyStatus: DutyStatusEnum.OFF_DUTY, shiftEndsAt: null };

    test('going on duty: updates the shift, starts distance tracking and broadcasts', async () => {
      repo.setDuty.mockResolvedValue(onDuty);

      const result = await service.setDutyStatus(USER_ID, {
        duty_status: DutyStatusEnum.ON_DUTY,
        shift_hours: 8,
      });

      expect(repo.setDuty).toHaveBeenCalledWith(
        USER_ID,
        DutyStatusEnum.ON_DUTY,
        8,
      );
      expect(distance.startSession).toHaveBeenCalledWith(USER_ID);
      expect(distance.endSession).not.toHaveBeenCalled();
      expect(redis.publish).toHaveBeenCalledWith(
        'duty:updates',
        JSON.stringify({ userId: USER_ID, role: 'driver', status: 'on duty' }),
      );
      expect(result).toBe(onDuty);
    });

    test('going off duty: ends the distance session first, then updates and broadcasts', async () => {
      repo.setDuty.mockResolvedValue(offDuty);

      const result = await service.setDutyStatus(USER_ID, {
        duty_status: DutyStatusEnum.OFF_DUTY,
      });

      expect(repo.setDuty).toHaveBeenCalledWith(
        USER_ID,
        DutyStatusEnum.OFF_DUTY,
        null,
      );
      expect(distance.endSession.mock.invocationCallOrder[0]).toBeLessThan(
        repo.setDuty.mock.invocationCallOrder[0],
      );
      expect(distance.startSession).not.toHaveBeenCalled();
      expect(redis.publish).toHaveBeenCalledWith(
        'duty:updates',
        JSON.stringify({ userId: USER_ID, role: 'driver', status: 'off duty' }),
      );
      expect(result).toBe(offDuty);
    });

    test('throws NotFoundException and does not start tracking or broadcast for unknown drivers', async () => {
      repo.setDuty.mockResolvedValue(null);

      await expect(
        service.setDutyStatus(USER_ID, {
          duty_status: DutyStatusEnum.ON_DUTY,
          shift_hours: 8,
        }),
      ).rejects.toThrow(new NotFoundException('Driver account not found'));
      expect(distance.startSession).not.toHaveBeenCalled();
      expect(redis.publish).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// DriverController
// ---------------------------------------------------------------------------
describe('DriverController', () => {
  let controller: DriverController;
  let driverService: {
    registerDriver: jest.Mock<DriverService['registerDriver']>;
    updateProfile: jest.Mock<DriverService['updateProfile']>;
    requestPasswordResetOtp: jest.Mock<
      DriverService['requestPasswordResetOtp']
    >;
    verifyPasswordResetOtp: jest.Mock<DriverService['verifyPasswordResetOtp']>;
    resetPassword: jest.Mock<DriverService['resetPassword']>;
    getDriverProfile: jest.Mock<DriverService['getDriverProfile']>;
    setDutyStatus: jest.Mock<DriverService['setDutyStatus']>;
  };
  let refreshCookie: { set: jest.Mock<RefreshCookieService['set']> };
  let incidentService: {
    getIncident: jest.Mock<(id: string) => Promise<unknown>>;
  };
  let redisService: { getFresh: jest.Mock<(id: string) => Promise<unknown>> };
  let distanceService: {
    getSnapshot: jest.Mock<DistanceService['getSnapshot']>;
  };

  const response = {} as unknown as FastifyReply;
  const NOW = new Date('2026-12-11T08:00:00.000Z');

  beforeEach(() => {
    silenceLogger();
    driverService = {
      registerDriver: jest.fn<DriverService['registerDriver']>(),
      updateProfile: jest.fn<DriverService['updateProfile']>(),
      requestPasswordResetOtp:
        jest.fn<DriverService['requestPasswordResetOtp']>(),
      verifyPasswordResetOtp:
        jest.fn<DriverService['verifyPasswordResetOtp']>(),
      resetPassword: jest
        .fn<DriverService['resetPassword']>()
        .mockResolvedValue(undefined),
      getDriverProfile: jest.fn<DriverService['getDriverProfile']>(),
      setDutyStatus: jest.fn<DriverService['setDutyStatus']>(),
    };
    refreshCookie = { set: jest.fn<RefreshCookieService['set']>() };
    incidentService = {
      getIncident: jest.fn<(id: string) => Promise<unknown>>(),
    };
    redisService = { getFresh: jest.fn<(id: string) => Promise<unknown>>() };
    distanceService = {
      getSnapshot: jest.fn<DistanceService['getSnapshot']>(),
    };
    mockHaversine.mockReset().mockReturnValue(1234);

    controller = new DriverController(
      driverService as unknown as DriverService,
      refreshCookie as unknown as RefreshCookieService,
      incidentService as unknown as IncidentService,
      redisService as unknown as RedisService,
      distanceService as unknown as DistanceService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('register creates the account, sets the refresh cookie and returns the tokens', async () => {
    const result = { id: USER_ID, ...tokens } as Awaited<
      ReturnType<DriverService['registerDriver']>
    >;
    driverService.registerDriver.mockResolvedValue(result);
    const dto = makeCreateDto();

    const returned = await controller.register(dto, response);

    expect(driverService.registerDriver).toHaveBeenCalledWith(
      dto,
      expect.any(Date),
    );
    expect(refreshCookie.set).toHaveBeenCalledWith(
      response,
      (tokens as unknown as { refreshToken: string }).refreshToken,
    );
    expect(returned).toBe(result);
  });

  test('register does not set a cookie when registration fails', async () => {
    driverService.registerDriver.mockRejectedValue(new ConflictException());

    await expect(
      controller.register(makeCreateDto(), response),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(refreshCookie.set).not.toHaveBeenCalled();
  });

  describe('updateProfile', () => {
    test('passes a verification timestamp when the mobile number is being changed', async () => {
      driverService.updateProfile.mockResolvedValue(profileRow);
      const dto = {
        m_number: '+639171234567',
        otp_code: '123456',
      } as PatchDriverProfileDto;

      await controller.updateProfile(dto, USER_ID);

      expect(driverService.updateProfile).toHaveBeenCalledWith(
        USER_ID,
        dto,
        expect.any(Date),
      );
    });

    test('passes no timestamp when the mobile number is untouched', async () => {
      driverService.updateProfile.mockResolvedValue(profileRow);
      const dto = { address: 'New address' } as PatchDriverProfileDto;

      const result = await controller.updateProfile(dto, USER_ID);

      expect(driverService.updateProfile).toHaveBeenCalledWith(
        USER_ID,
        dto,
        undefined,
      );
      expect(result).toBe(profileRow);
    });
  });

  test('password reset endpoints delegate to the service', async () => {
    const otpResult = { expires_in_seconds: 600, resend_after_seconds: 60 };
    const tokenResult = {
      reset_token: 'a'.repeat(64),
      expires_in_seconds: 600,
    };
    driverService.requestPasswordResetOtp.mockResolvedValue(otpResult);
    driverService.verifyPasswordResetOtp.mockResolvedValue(tokenResult);

    const identity = {
      email: 'driver@example.com',
    } as PasswordResetIdentityDto;
    const verify = {
      email: 'driver@example.com',
      otp_code: '123456',
    } as VerifyOtpDto;
    const reset = {
      reset_token: 'a'.repeat(64),
      new_password: 'StrongPass123!',
    };

    await expect(controller.requestPasswordReset(identity)).resolves.toBe(
      otpResult,
    );
    await expect(controller.verifyPasswordResetOtp(verify)).resolves.toBe(
      tokenResult,
    );
    await expect(controller.resetPassword(reset)).resolves.toBeUndefined();

    expect(driverService.requestPasswordResetOtp).toHaveBeenCalledWith(
      identity,
    );
    expect(driverService.verifyPasswordResetOtp).toHaveBeenCalledWith(verify);
    expect(driverService.resetPassword).toHaveBeenCalledWith(reset);
  });

  test('getDriverUserProfile returns the authenticated driver profile', async () => {
    driverService.getDriverProfile.mockResolvedValue(profileRow);

    await expect(controller.getDriverUserProfile(USER_ID)).resolves.toBe(
      profileRow,
    );
    expect(driverService.getDriverProfile).toHaveBeenCalledWith(USER_ID);
  });

  test('changeDuty delegates to the service', async () => {
    const dto = {
      duty_status: DutyStatusEnum.ON_DUTY,
      shift_hours: 8,
    } as ChangeDutyDto;
    const result = { dutyStatus: DutyStatusEnum.ON_DUTY, shiftEndsAt: NOW };
    driverService.setDutyStatus.mockResolvedValue(result);

    await expect(controller.changeDuty(USER_ID, dto)).resolves.toBe(result);
    expect(driverService.setDutyStatus).toHaveBeenCalledWith(USER_ID, dto);
  });

  test('getDistanceTelemetry returns the snapshot for the authenticated driver', async () => {
    const snapshot: DistanceSnapshot = {
      duty_status: 'on_duty',
      session: null,
      last_shift: null,
    };
    distanceService.getSnapshot.mockResolvedValue(snapshot);

    await expect(controller.getDistanceTelemetry(USER_ID)).resolves.toBe(
      snapshot,
    );
    expect(distanceService.getSnapshot).toHaveBeenCalledWith(USER_ID);
  });

  describe('getResponderDistance', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
    });

    const claimedIncident = { driver_id: USER_ID, claimed_by_id: RESPONDER_ID };
    const location = (ageMs: number) => ({
      lat: 14.6,
      lng: 121.0,
      updated_at: NOW.getTime() - ageMs,
    });

    test('forbids reading another driver’s data', async () => {
      await expect(
        controller.getResponderDistance(OTHER_ID, INCIDENT_ID, USER_ID),
      ).rejects.toThrow(
        new ForbiddenException('You can only access your own driver data'),
      );
      expect(incidentService.getIncident).not.toHaveBeenCalled();
    });

    test('404s when the incident does not exist', async () => {
      incidentService.getIncident.mockResolvedValue(null);

      await expect(
        controller.getResponderDistance(USER_ID, INCIDENT_ID, USER_ID),
      ).rejects.toThrow(new NotFoundException('Incident not found'));
    });

    test('forbids incidents that belong to another driver', async () => {
      incidentService.getIncident.mockResolvedValue({
        driver_id: OTHER_ID,
        claimed_by_id: RESPONDER_ID,
      });

      await expect(
        controller.getResponderDistance(USER_ID, INCIDENT_ID, USER_ID),
      ).rejects.toThrow(
        new ForbiddenException('This incident does not belong to you'),
      );
    });

    test('returns -1 without looking up locations when no responder has claimed it', async () => {
      incidentService.getIncident.mockResolvedValue({
        driver_id: USER_ID,
        claimed_by_id: null,
      });

      const result = await controller.getResponderDistance(
        USER_ID,
        INCIDENT_ID,
        USER_ID,
      );

      expect(result).toEqual({
        distanceMeters: -1,
        calculatedAt: NOW.toISOString(),
        locationAgeMs: 0,
        isStale: false,
      });
      expect(redisService.getFresh).not.toHaveBeenCalled();
    });

    test('computes the distance from both fresh locations', async () => {
      incidentService.getIncident.mockResolvedValue(claimedIncident);
      const driverLoc = location(2_000);
      const responderLoc = location(5_000);
      redisService.getFresh.mockImplementation((id) =>
        Promise.resolve(id === USER_ID ? driverLoc : responderLoc),
      );

      const result = await controller.getResponderDistance(
        USER_ID,
        INCIDENT_ID,
        USER_ID,
      );

      expect(mockHaversine).toHaveBeenCalledWith(driverLoc, responderLoc);
      expect(result).toEqual({
        distanceMeters: 1234,
        calculatedAt: NOW.toISOString(),
        locationAgeMs: 5_000, // the older of the two
        isStale: false,
      });
    });

    test('flags the result as stale when either location is older than 30s', async () => {
      incidentService.getIncident.mockResolvedValue(claimedIncident);
      redisService.getFresh.mockImplementation((id) =>
        Promise.resolve(id === USER_ID ? location(1_000) : location(31_000)),
      );

      const result = await controller.getResponderDistance(
        USER_ID,
        INCIDENT_ID,
        USER_ID,
      );

      expect(result.isStale).toBe(true);
      expect(result.locationAgeMs).toBe(31_000);
      expect(result.distanceMeters).toBe(1234);
    });

    test('is not stale at exactly 30s', async () => {
      incidentService.getIncident.mockResolvedValue(claimedIncident);
      redisService.getFresh.mockResolvedValue(location(30_000));

      const result = await controller.getResponderDistance(
        USER_ID,
        INCIDENT_ID,
        USER_ID,
      );

      expect(result.isStale).toBe(false);
    });

    test.each([
      ['driver', (id: string) => (id === USER_ID ? null : location(1_000))],
      ['responder', (id: string) => (id === USER_ID ? location(1_000) : null)],
    ])(
      'returns -1 and stale when the %s location is missing',
      async (_label, pick) => {
        incidentService.getIncident.mockResolvedValue(claimedIncident);
        redisService.getFresh.mockImplementation((id) =>
          Promise.resolve(pick(id)),
        );

        const result = await controller.getResponderDistance(
          USER_ID,
          INCIDENT_ID,
          USER_ID,
        );

        expect(result.distanceMeters).toBe(-1);
        expect(result.isStale).toBe(true);
        expect(result.locationAgeMs).toBe(Number.POSITIVE_INFINITY);
        expect(mockHaversine).not.toHaveBeenCalled();
      },
    );
  });
});

// ---------------------------------------------------------------------
// rich_data_audiences: fetch, update, account creation
// ---------------------------------------------------------------------
describe('rich_data_audiences', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const parse = (metatype: typeof CreateDriverDto, value: object) =>
    pipe.transform(value, { type: 'body', metatype }) as Promise<
      Record<string, unknown>
    >;

  const fakeDb = () => {
    const query = jest
      .fn<(sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>>()
      .mockResolvedValue({ rows: [{ id: 'new-id' }] });
    const db = {
      query,
      withTransaction: (fn: (client: unknown) => unknown) => fn({ query }),
    };
    return { query, repo: new DriverRepository(db as never) };
  };

  test.each([
    [[]],
    [[RichDataAudienceEnum.ALL]],
    [[RichDataAudienceEnum.RESPONDER, RichDataAudienceEnum.PEER]],
  ])('registration accepts %j', async (audiences) => {
    const result = await parse(CreateDriverDto, {
      ...makeCreateDto(),
      rich_data_audiences: audiences,
    });
    expect(result.rich_data_audiences).toEqual(audiences);
  });

  test.each([
    [null],
    ['all'],
    [['everyone']],
    [[RichDataAudienceEnum.PEER, RichDataAudienceEnum.PEER]],
  ])('registration rejects %j', async (audiences) => {
    await expect(
      parse(CreateDriverDto, {
        ...makeCreateDto(),
        rich_data_audiences: audiences,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  test('an update to [] reaches the profile patch', () => {
    const patch = toDriverProfilePatch({ rich_data_audiences: [] });
    expect(patch.rich_data_audiences).toEqual([]);
  });

  test('fetch casts the enum array to text[]', async () => {
    const { query, repo } = fakeDb();
    await repo.findProfileById('id');
    expect(query.mock.calls[0][0]).toContain('p.rich_data_audiences::text[]');
  });

  test('update writes [] with the enum array cast', async () => {
    const { query, repo } = fakeDb();
    await repo.updateDriverProfile('id', { rich_data_audiences: [] });
    expect(query.mock.calls[0][0]).toContain('::rich_data_audience[]');
    expect(query.mock.calls[0][1]).toEqual(['id', []]);
  });

  test.each([
    [undefined, null],
    [[], []],
    [[RichDataAudienceEnum.PEER], [RichDataAudienceEnum.PEER]],
  ])('account creation stores %j as %j', async (chosen, stored) => {
    const { query, repo } = fakeDb();
    await repo.createDriverAccount(
      {} as never,
      { rich_data_audiences: chosen } as never,
    );
    const insert = query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO d_profile'),
    );
    expect(insert?.[0]).toContain('COALESCE($17');
    expect(insert?.[1]?.[16]).toEqual(stored);
  });
});
