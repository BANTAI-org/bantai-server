import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import * as bcrypt from 'bcrypt';

import { ResponderService } from './responders.service';
import { ResponderRepository } from './responders.repository';
import { RespondersController } from './responders.controller';
import { DatabaseService } from '../../database/database.service';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Role } from '../../common/enums/role-enum';
import { AccountStatusEnum } from '../auth/enums/account-status.enum';
import { AuthService } from '../auth/auth.service';
import { RedisService } from '../redis/redis.service';
import { REDIS_CLIENT } from '../redis/provider/redis.provider';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { SmsService } from '../sms/sms.service';
import { EmailOtpService } from '../email/email-otp.service';
import { AgencyTypeEnum } from './enums/agency-type.enum';
import { AvailabilityStatusEnum } from './enums/availability-status.enum';
import { PoliceRank } from './enums/police-rank.enum';
import { CreateResponderDto } from './dto/create-responder.dto';
import { PatchResponderProfileDto } from './dto/patch-responder-profile.dto';
import { PasswordResetIdentityDto } from './dto/password-reset-identity.dto';
import { ResetPasswordDto } from './dto/password-reset.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { SendOtpDto } from './dto/send-otp.dto';
import {
  BCRYPT_ROUNDS,
  INVALID_CODE_MESSAGE,
  RESET_MAX_SENDS_PER_HOUR,
  RESET_MAX_VERIFY_ATTEMPTS,
  RESET_OTP_PURPOSE,
  RESET_RESEND_COOLDOWN_SECONDS,
  RESET_SESSION_EXPIRED_MESSAGE,
  RESET_TOKEN_TTL_SECONDS,
  PG_UNIQUE_VIOLATION,
  PG_CHECK_VIOLATION,
  PG_NOT_NULL_VIOLATION,
} from './util/otp-policey.util';

// ---------------------------------------------------------------------------
// Module mocks: keep the unit tests free of real Redis / SMS / email / auth.
// ---------------------------------------------------------------------------
jest.mock('bcrypt');

jest.mock('../auth/auth.service', () => ({
  AuthService: class AuthService {},
}));
jest.mock('../redis/redis.service', () => ({
  RedisService: class RedisService {},
}));
jest.mock('../redis/provider/redis.provider', () => ({
  REDIS_CLIENT: 'REDIS_CLIENT',
}));
jest.mock('../audit-logs/audit-logs.service', () => ({
  AuditLogsService: class AuditLogsService {},
}));
jest.mock('../sms/sms.service', () => ({ SmsService: class SmsService {} }));
jest.mock('../email/email-otp.service', () => ({
  EMAIL_OTP_TTL_SECONDS: 300,
  EmailOtpService: class EmailOtpService {},
}));
// Deterministic duck-typed pg error check.
jest.mock('./util/pg-error.util', () => ({
  isPgError: (e: unknown) => typeof e === 'object' && e !== null && 'code' in e,
}));

const flushPromises = () => new Promise<void>((r) => setImmediate(r));

/** Builds a DTO-shaped test input without a type assertion at the call site. */
const dtoOf = <T>(value: unknown): T => value as T;

/** Reads `.message` off a caught value. */
const messageOf = (e: unknown): string => (e as Error).message;

/** Typed access to the arguments of the nth call of a jest mock. */
const callArgs = (fn: jest.Mock, n = 0): unknown[] =>
  (fn.mock.calls as unknown[][])[n];

const bcryptCompare = bcrypt.compare as unknown as jest.Mock;
const bcryptHash = bcrypt.hash as unknown as jest.Mock;

// A rank that is guaranteed not to be NONE, whatever the enum contains.
const REAL_RANK = Object.values(PoliceRank).find(
  (r) => r !== PoliceRank.NONE,
) as PoliceRank;
const TANOD = 'barangay_tanod' as AgencyTypeEnum;

const USER_ID = 'user-1';
const CC_ID = 'cc-1';

// ===========================================================================
// ResponderService
// ===========================================================================
describe('ResponderService', () => {
  let service: ResponderService;

  const repo = {
    createResponderProfile: jest.fn(),
    setOnDutyAvailability: jest.fn(),
    setOffDutyAvailability: jest.fn(),
    expireDueShifts: jest.fn(),
    findProfileById: jest.fn(),
    updateUserAccount: jest.fn(),
    getPasswordHash: jest.fn(),
    updatePassword: jest.fn(),
    findResponderForPasswordReset: jest.fn(),
    resetPasswordAndRevokeSessions: jest.fn(),
  };
  const authService = {
    createActivationToken: jest.fn(),
    generateTokens: jest.fn(),
  };
  const redisService = { getFresh: jest.fn(), remove: jest.fn() };
  const auditLogs = { createAudit: jest.fn() };
  const sms = { sendOtp: jest.fn(), verifyOtp: jest.fn() };
  const emailOtp = { send: jest.fn(), verify: jest.fn() };

  const execMock = jest.fn();
  const multiChain = {
    incr: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    exec: execMock,
  };
  const redis = {
    publish: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    getdel: jest.fn(),
    multi: jest.fn(() => multiChain),
  };

  /** Make the next hitCounter() call return `n`. */
  const counter = (n: number) =>
    execMock.mockResolvedValueOnce([
      [null, n],
      [null, 1],
    ]);

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        ResponderService,
        { provide: ResponderRepository, useValue: repo },
        { provide: AuthService, useValue: authService },
        { provide: RedisService, useValue: redisService },
        { provide: AuditLogsService, useValue: auditLogs },
        { provide: SmsService, useValue: sms },
        { provide: EmailOtpService, useValue: emailOtp },
        { provide: REDIS_CLIENT, useValue: redis },
      ],
    }).compile();

    service = moduleRef.get(ResponderService);
  });

  afterEach(() => jest.restoreAllMocks());

  // -------------------------------------------------------------------------
  describe('createResponder', () => {
    const baseDto = {
      f_name: 'Juan',
      l_name: 'Dela Cruz',
      m_name: undefined,
      email: 'juan@example.com',
    };

    const make = (extra: Record<string, unknown>) =>
      dtoOf<CreateResponderDto>({ ...baseDto, ...extra });

    beforeEach(() => {
      repo.createResponderProfile.mockResolvedValue({ id: 'new-id' });
      authService.createActivationToken.mockResolvedValue(undefined);
      auditLogs.createAudit.mockResolvedValue(undefined);
    });

    it('creates a barangay tanod with no call sign or rank requirements', async () => {
      const result = await service.createResponder(
        make({ agency: TANOD }),
        CC_ID,
        'admin-1',
      );

      expect(result).toEqual({ id: 'new-id' });
      expect(repo.createResponderProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'juan@example.com',
          role: Role.RESPONDER,
          command_center_id: CC_ID,
          m_name: null,
        }),
        { agency: TANOD, call_sign: null, rank: PoliceRank.NONE },
      );
    });

    it('creates a police responder with call sign and rank', async () => {
      await service.createResponder(
        make({
          agency: AgencyTypeEnum.POLICE,
          call_sign: 'ALPHA-1',
          rank: REAL_RANK,
        }),
        CC_ID,
        'admin-1',
      );

      expect(repo.createResponderProfile).toHaveBeenCalledWith(
        expect.anything(),
        {
          agency: AgencyTypeEnum.POLICE,
          call_sign: 'ALPHA-1',
          rank: REAL_RANK,
        },
      );
    });

    it('rejects police without a call sign', async () => {
      await expect(
        service.createResponder(
          make({ agency: AgencyTypeEnum.POLICE, rank: REAL_RANK }),
          CC_ID,
          'admin-1',
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repo.createResponderProfile).not.toHaveBeenCalled();
    });

    it('rejects police with no rank (defaults to NONE)', async () => {
      await expect(
        service.createResponder(
          make({ agency: AgencyTypeEnum.POLICE, call_sign: 'ALPHA-1' }),
          CC_ID,
          'admin-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects MDRRMO without a call sign', async () => {
      await expect(
        service.createResponder(
          make({ agency: AgencyTypeEnum.MDRRMO }),
          CC_ID,
          'admin-1',
        ),
      ).rejects.toThrow('MDRRMO responders require a call sign.');
    });

    it('accepts MDRRMO with a call sign', async () => {
      await service.createResponder(
        make({ agency: AgencyTypeEnum.MDRRMO, call_sign: 'RESCUE-2' }),
        CC_ID,
        'admin-1',
      );
      expect(repo.createResponderProfile).toHaveBeenCalled();
    });

    it('rejects a responder with no agency', async () => {
      await expect(
        service.createResponder(make({}), CC_ID, 'admin-1'),
      ).rejects.toThrow('agency is required when creating a responder.');
    });

    it('creates an admin without any profile data', async () => {
      await service.createResponder(
        make({ role: Role.ADMIN }),
        CC_ID,
        'admin-1',
      );

      expect(repo.createResponderProfile).toHaveBeenCalledWith(
        expect.objectContaining({ role: Role.ADMIN }),
        undefined,
      );
    });

    it('maps a unique violation to ConflictException', async () => {
      repo.createResponderProfile.mockRejectedValue({
        code: PG_UNIQUE_VIOLATION,
      });

      await expect(
        service.createResponder(make({ agency: TANOD }), CC_ID, 'admin-1'),
      ).rejects.toThrow(ConflictException);
      expect(authService.createActivationToken).not.toHaveBeenCalled();
    });

    it('maps any other DB failure to InternalServerErrorException', async () => {
      repo.createResponderProfile.mockRejectedValue(new Error('boom'));

      await expect(
        service.createResponder(make({ agency: TANOD }), CC_ID, 'admin-1'),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('tells the caller the account exists when the activation email fails', async () => {
      authService.createActivationToken.mockRejectedValue(new Error('smtp'));

      await expect(
        service.createResponder(make({ agency: TANOD }), CC_ID, 'admin-1'),
      ).rejects.toThrow(/account was created/i);
    });

    it('writes an audit log with the actor and command center', async () => {
      await service.createResponder(make({ agency: TANOD }), CC_ID, 'admin-1');

      expect(auditLogs.createAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: 'admin-1',
          commandCenterId: CC_ID,
          targetEntity: 'user_account',
          targetId: 'new-id',
          oldPayload: null,
        }),
      );
    });

    it('still succeeds when the audit log fails', async () => {
      auditLogs.createAudit.mockRejectedValue(new Error('audit down'));

      await expect(
        service.createResponder(make({ agency: TANOD }), CC_ID, 'admin-1'),
      ).resolves.toEqual({ id: 'new-id' });
    });
  });

  // -------------------------------------------------------------------------
  describe('goOnDuty', () => {
    const fix = { latitude: 14.65, longitude: 120.97, accuracy_meters: 5 };

    beforeEach(() => {
      redisService.getFresh.mockResolvedValue(fix);
      redisService.remove.mockResolvedValue(undefined);
      redis.publish.mockResolvedValue(1);
      repo.setOnDutyAvailability.mockResolvedValue({
        status: 'UPDATED',
        distance_meters: 10,
      });
    });

    it('uses the Redis fix (not the request) and the requested duration', async () => {
      const before = Date.now();
      const result = await service.goOnDuty(USER_ID, 60);

      expect(redisService.getFresh).toHaveBeenCalledWith(USER_ID, 30_000);
      expect(repo.setOnDutyAvailability).toHaveBeenCalledWith(
        USER_ID,
        { latitude: fix.latitude, longitude: fix.longitude },
        expect.any(Date),
      );
      expect(result.availability).toBe(AvailabilityStatusEnum.ON_DUTY);

      const endsAt = new Date(String(result.shift_ends_at)).getTime();
      expect(endsAt).toBeGreaterThanOrEqual(before + 60 * 60_000);
      expect(endsAt).toBeLessThan(before + 60 * 60_000 + 5_000);
    });

    it('defaults to a 12 hour shift', async () => {
      const before = Date.now();
      const result = await service.goOnDuty(USER_ID);
      const endsAt = new Date(String(result.shift_ends_at)).getTime();

      expect(endsAt).toBeGreaterThanOrEqual(before + 12 * 60 * 60_000);
      expect(endsAt).toBeLessThan(before + 12 * 60 * 60_000 + 5_000);
    });

    it('publishes a duty update', async () => {
      await service.goOnDuty(USER_ID, 30);

      expect(redis.publish).toHaveBeenCalledWith(
        'duty:updates',
        JSON.stringify({
          userId: USER_ID,
          role: 'responder',
          status: 'on duty',
        }),
      );
    });

    it('accepts a fix with null accuracy', async () => {
      redisService.getFresh.mockResolvedValue({
        ...fix,
        accuracy_meters: null,
      });
      await expect(service.goOnDuty(USER_ID)).resolves.toBeDefined();
    });

    it('returns 503 when the location service errors', async () => {
      redisService.getFresh.mockRejectedValue(new Error('redis down'));
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('returns 400 when there is no fresh location', async () => {
      redisService.getFresh.mockResolvedValue(null);
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        BadRequestException,
      );
      expect(repo.setOnDutyAvailability).not.toHaveBeenCalled();
    });

    it('rejects a fix with accuracy worse than 30 m', async () => {
      redisService.getFresh.mockResolvedValue({ ...fix, accuracy_meters: 31 });
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(/too weak/);
    });

    it('accepts a fix with accuracy of exactly 30 m', async () => {
      redisService.getFresh.mockResolvedValue({ ...fix, accuracy_meters: 30 });
      await expect(service.goOnDuty(USER_ID)).resolves.toBeDefined();
    });

    it('maps NOT_FOUND to 404', async () => {
      repo.setOnDutyAvailability.mockResolvedValue({ status: 'NOT_FOUND' });
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('maps OUT_OF_RANGE to 403 with the rounded distance', async () => {
      repo.setOnDutyAvailability.mockResolvedValue({
        status: 'OUT_OF_RANGE',
        distance_meters: 123.6,
      });
      const err = await service.goOnDuty(USER_ID).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ForbiddenException);
      expect(messageOf(err)).toContain('124 m');
      expect(messageOf(err)).toContain('on duty');
    });

    it('maps INVALID_STATE (already on duty) to 409', async () => {
      repo.setOnDutyAvailability.mockResolvedValue({
        status: 'INVALID_STATE',
        availability: AvailabilityStatusEnum.ON_DUTY,
      });
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        'You are already on duty.',
      );
    });

    it.each([
      AvailabilityStatusEnum.DISPATCHED,
      AvailabilityStatusEnum.EN_ROUTE,
    ])(
      'maps INVALID_STATE (%s) to the handling-an-incident message',
      async (availability) => {
        repo.setOnDutyAvailability.mockResolvedValue({
          status: 'INVALID_STATE',
          availability,
        });
        await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
          /handling an incident/,
        );
      },
    );

    it('uses the "status just changed" message for a lost race', async () => {
      repo.setOnDutyAvailability.mockResolvedValue({
        status: 'INVALID_STATE',
        availability: AvailabilityStatusEnum.OFF_DUTY,
      });
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        /status just changed/,
      );
    });

    it('wraps repository errors in InternalServerErrorException', async () => {
      repo.setOnDutyAvailability.mockRejectedValue(new Error('db'));
      await expect(service.goOnDuty(USER_ID)).rejects.toThrow(
        InternalServerErrorException,
      );
      expect(redis.publish).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  describe('goOffDuty', () => {
    const fix = { latitude: 14.65, longitude: 120.97, accuracy_meters: 5 };

    beforeEach(() => {
      redisService.getFresh.mockResolvedValue(fix);
      redisService.remove.mockResolvedValue(undefined);
      redis.publish.mockResolvedValue(1);
      repo.setOffDutyAvailability.mockResolvedValue({
        status: 'UPDATED',
        distance_meters: 10,
      });
    });

    it('goes off duty, stops tracking and publishes', async () => {
      const result = await service.goOffDuty(USER_ID);

      expect(result).toEqual({
        availability: AvailabilityStatusEnum.OFF_DUTY,
        shift_ends_at: null,
      });
      expect(redisService.remove).toHaveBeenCalledWith(USER_ID, 'responder');
      expect(redis.publish).toHaveBeenCalledWith(
        'duty:updates',
        JSON.stringify({
          userId: USER_ID,
          role: 'responder',
          status: 'off duty',
        }),
      );
    });

    it('does not fail when clearing the live location fails', async () => {
      redisService.remove.mockRejectedValue(new Error('redis'));
      await expect(service.goOffDuty(USER_ID)).resolves.toEqual(
        expect.objectContaining({
          availability: AvailabilityStatusEnum.OFF_DUTY,
        }),
      );
    });

    it('uses the "off duty" label on out-of-range errors', async () => {
      repo.setOffDutyAvailability.mockResolvedValue({
        status: 'OUT_OF_RANGE',
        distance_meters: 80,
      });
      await expect(service.goOffDuty(USER_ID)).rejects.toThrow(/off duty/);
      expect(redisService.remove).not.toHaveBeenCalled();
    });

    it('reports "already off duty"', async () => {
      repo.setOffDutyAvailability.mockResolvedValue({
        status: 'INVALID_STATE',
        availability: AvailabilityStatusEnum.OFF_DUTY,
      });
      await expect(service.goOffDuty(USER_ID)).rejects.toThrow(
        'You are already off duty.',
      );
    });

    it('requires a fresh location', async () => {
      redisService.getFresh.mockResolvedValue(null);
      await expect(service.goOffDuty(USER_ID)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('expireDueShifts', () => {
    it('returns the count, clears tracking and publishes for each user', async () => {
      repo.expireDueShifts.mockResolvedValue(['a', 'b']);
      redisService.remove.mockResolvedValue(undefined);

      await expect(service.expireDueShifts()).resolves.toBe(2);

      expect(redisService.remove).toHaveBeenCalledTimes(2);
      expect(redis.publish).toHaveBeenCalledTimes(2);
      expect(redis.publish).toHaveBeenCalledWith(
        'duty:updates',
        JSON.stringify({ userId: 'a', role: 'responder', status: 'off duty' }),
      );
    });

    it('returns 0 when nothing expired', async () => {
      repo.expireDueShifts.mockResolvedValue([]);
      await expect(service.expireDueShifts()).resolves.toBe(0);
      expect(redis.publish).not.toHaveBeenCalled();
    });

    it('never throws when the sweep fails', async () => {
      repo.expireDueShifts.mockRejectedValue(new Error('db'));
      await expect(service.expireDueShifts()).resolves.toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('getProfile / getCurrentAvailability', () => {
    it('getProfile delegates to the repository', async () => {
      repo.findProfileById.mockResolvedValue({ id: USER_ID });
      await expect(service.getProfile(USER_ID)).resolves.toEqual({
        id: USER_ID,
      });
      expect(repo.findProfileById).toHaveBeenCalledWith(USER_ID);
    });

    it('throws 404 when the profile does not exist', async () => {
      repo.findProfileById.mockResolvedValue(null);
      await expect(service.getCurrentAvailability(USER_ID)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('reports seconds left for an active shift', async () => {
      const endsAt = new Date(Date.now() + 90_000);
      repo.findProfileById.mockResolvedValue({
        availability: AvailabilityStatusEnum.ON_DUTY,
        shift_ends_at: endsAt,
      });

      const res = await service.getCurrentAvailability(USER_ID);

      expect(res.isOnDuty).toBe(true);
      expect(res.shiftSecondsLeft).toBeGreaterThanOrEqual(88);
      expect(res.shiftSecondsLeft).toBeLessThanOrEqual(90);
      expect(res.shiftEndsAt).toBe(endsAt.toISOString());
      expect(res.dutyStatus).toBe(AvailabilityStatusEnum.ON_DUTY);
    });

    it('treats an expired but unswept shift as off duty with 0 seconds left', async () => {
      repo.findProfileById.mockResolvedValue({
        availability: AvailabilityStatusEnum.ON_DUTY,
        shift_ends_at: new Date(Date.now() - 1000),
      });

      const res = await service.getCurrentAvailability(USER_ID);
      expect(res.isOnDuty).toBe(false);
      expect(res.shiftSecondsLeft).toBe(0);
    });

    it('returns null seconds and shiftEndsAt when off duty', async () => {
      repo.findProfileById.mockResolvedValue({
        availability: AvailabilityStatusEnum.OFF_DUTY,
        shift_ends_at: null,
      });

      const res = await service.getCurrentAvailability(USER_ID);
      expect(res).toEqual({
        availability: AvailabilityStatusEnum.OFF_DUTY,
        isOnDuty: false,
        shiftEndsAt: null,
        shiftSecondsLeft: null,
        dutyStatus: AvailabilityStatusEnum.OFF_DUTY,
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('updateProfile', () => {
    it('requires phone_verified_at when changing m_number', async () => {
      await expect(
        service.updateProfile(
          USER_ID,
          dtoOf<PatchResponderProfileDto>({
            m_number: '+639171234567',
          }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repo.updateUserAccount).not.toHaveBeenCalled();
    });

    it('updates m_number and phone_verified_at, then returns the profile', async () => {
      const verifiedAt = '2026-01-01T00:00:00.000Z';
      repo.updateUserAccount.mockResolvedValue(true);
      repo.findProfileById.mockResolvedValue({ id: USER_ID });

      const res = await service.updateProfile(
        USER_ID,
        dtoOf<PatchResponderProfileDto>({
          m_number: '+639171234567',
          phone_verified_at: verifiedAt,
        }),
      );

      expect(repo.updateUserAccount).toHaveBeenCalledWith(USER_ID, {
        m_number: '+639171234567',
        phone_verified_at: new Date(verifiedAt),
      });
      expect(res).toEqual({ id: USER_ID });
    });

    it('skips the update when nothing is patchable', async () => {
      repo.findProfileById.mockResolvedValue({ id: USER_ID });

      await service.updateProfile(USER_ID, dtoOf<PatchResponderProfileDto>({}));

      expect(repo.updateUserAccount).not.toHaveBeenCalled();
      expect(repo.findProfileById).toHaveBeenCalledWith(USER_ID);
    });
  });

  // -------------------------------------------------------------------------
  describe('mobile number OTP', () => {
    it('sends an OTP and returns the expiry', async () => {
      repo.findProfileById.mockResolvedValue({ id: USER_ID });
      sms.sendOtp.mockResolvedValue(undefined);

      const res = await service.requestMnumberOtp(
        USER_ID,
        dtoOf<SendOtpDto>({
          m_number: '+639171234567',
        }),
      );

      expect(sms.sendOtp).toHaveBeenCalledWith('+639171234567');
      expect(res).toEqual({ expiresIn: 600 });
    });

    it('rejects a request without a mobile number', async () => {
      await expect(
        service.requestMnumberOtp(USER_ID, dtoOf<SendOtpDto>({})),
      ).rejects.toThrow('Mobile number is required');
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    it('verifies an OTP and returns a timestamp', async () => {
      repo.findProfileById.mockResolvedValue({ id: USER_ID });
      sms.verifyOtp.mockResolvedValue(undefined);

      const res = await service.verifyMnumberOtp(
        USER_ID,
        dtoOf<VerifyOtpDto>({
          m_number: '+639171234567',
          otp_code: '123456',
        }),
      );

      expect(sms.verifyOtp).toHaveBeenCalledWith('+639171234567', '123456');
      expect(res.verified).toBe(true);
      expect(new Date(res.phone_verified_at).toString()).not.toBe(
        'Invalid Date',
      );
    });

    it('rejects verification without a mobile number', async () => {
      await expect(
        service.verifyMnumberOtp(
          USER_ID,
          dtoOf<VerifyOtpDto>({
            otp_code: '123456',
          }),
        ),
      ).rejects.toThrow('Mobile number is required');
    });

    it('propagates a wrong-code failure from the SMS service', async () => {
      repo.findProfileById.mockResolvedValue({ id: USER_ID });
      sms.verifyOtp.mockRejectedValue(new BadRequestException('bad code'));

      await expect(
        service.verifyMnumberOtp(
          USER_ID,
          dtoOf<VerifyOtpDto>({
            m_number: '+639171234567',
            otp_code: '000000',
          }),
        ),
      ).rejects.toThrow('bad code');
    });
  });

  // -------------------------------------------------------------------------
  describe('requestPasswordResetOtp', () => {
    const target = {
      id: 'resp-1',
      email: 'Juan@Example.com',
      m_number: '+639171234567',
    };

    beforeEach(() => {
      repo.findResponderForPasswordReset.mockResolvedValue(target);
      redis.set.mockResolvedValue('OK');
      redis.del.mockResolvedValue(1);
      emailOtp.send.mockResolvedValue(undefined);
      sms.sendOtp.mockResolvedValue(undefined);
      counter(1);
    });

    const request = (dto: Record<string, unknown>) =>
      service.requestPasswordResetOtp(dtoOf<PasswordResetIdentityDto>(dto));

    it('returns the same response shape on success', async () => {
      await expect(request({ email: 'juan@example.com' })).resolves.toEqual({
        expiresIn: 300,
        resendAfter: RESET_RESEND_COOLDOWN_SECONDS,
      });
    });

    it('answers identically for an email with no resettable account, and sends nothing', async () => {
      // Unknown, social-only, pending-activation and soft-deleted accounts
      // are all filtered out by the repository lookup.
      repo.findResponderForPasswordReset.mockResolvedValue(null);

      await expect(request({ email: 'x@example.com' })).resolves.toEqual({
        expiresIn: 300,
        resendAfter: RESET_RESEND_COOLDOWN_SECONDS,
      });
      await flushPromises();

      expect(emailOtp.send).not.toHaveBeenCalled();
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    it('requires exactly one identifier', async () => {
      await expect(request({})).rejects.toThrow(
        'Provide exactly one of id, email or m_number.',
      );
      await expect(
        request({ id: 'a', m_number: '+639171234567' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('answers identically when no account matches, and sends nothing', async () => {
      repo.findResponderForPasswordReset.mockResolvedValue(null);

      await expect(request({ id: 'ghost' })).resolves.toEqual({
        expiresIn: 300,
        resendAfter: RESET_RESEND_COOLDOWN_SECONDS,
      });
      await flushPromises();

      expect(emailOtp.send).not.toHaveBeenCalled();
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    it('sends an email code (lower-cased) when identified by email', async () => {
      await request({ email: 'Juan@Example.com' });
      await flushPromises();

      expect(emailOtp.send).toHaveBeenCalledWith(
        'juan@example.com',
        RESET_OTP_PURPOSE,
      );
      expect(sms.sendOtp).not.toHaveBeenCalled();
    });

    it('sends SMS to the supplied number when identified by m_number', async () => {
      await request({ m_number: '+639170000000' });
      await flushPromises();

      expect(sms.sendOtp).toHaveBeenCalledWith('+639170000000');
    });

    it('sends SMS to the phone on file when identified by id', async () => {
      await request({ id: 'resp-1' });
      await flushPromises();

      expect(sms.sendOtp).toHaveBeenCalledWith(target.m_number);
    });

    it('falls back to email by id when no phone is on file', async () => {
      repo.findResponderForPasswordReset.mockResolvedValue({
        ...target,
        m_number: null,
      });
      await request({ id: 'resp-1' });
      await flushPromises();

      expect(emailOtp.send).toHaveBeenCalledWith(
        'juan@example.com',
        RESET_OTP_PURPOSE,
      );
    });

    it('claims the cooldown with SET NX and resets the attempt counter after sending', async () => {
      await request({ id: 'resp-1' });
      await flushPromises();

      expect(redis.set).toHaveBeenCalledWith(
        'pwreset:cooldown:resp-1',
        '1',
        'EX',
        RESET_RESEND_COOLDOWN_SECONDS,
        'NX',
      );
      expect(redis.del).toHaveBeenCalledWith('pwreset:attempts:resp-1');
    });

    it('sends nothing while the cooldown is active', async () => {
      redis.set.mockResolvedValue(null);
      await request({ id: 'resp-1' });
      await flushPromises();

      expect(sms.sendOtp).not.toHaveBeenCalled();
      expect(emailOtp.send).not.toHaveBeenCalled();
    });

    it('sends nothing once the hourly send cap is exceeded', async () => {
      execMock.mockReset();
      counter(RESET_MAX_SENDS_PER_HOUR + 1);

      await request({ id: 'resp-1' });
      await flushPromises();

      expect(sms.sendOtp).not.toHaveBeenCalled();
      expect(emailOtp.send).not.toHaveBeenCalled();
    });

    it('releases the cooldown and swallows the error when delivery fails', async () => {
      sms.sendOtp.mockRejectedValue(new Error('provider down'));

      await expect(request({ id: 'resp-1' })).resolves.toBeDefined();
      await flushPromises();

      expect(redis.del).toHaveBeenCalledWith('pwreset:cooldown:resp-1');
      expect(redis.del).not.toHaveBeenCalledWith('pwreset:attempts:resp-1');
    });

    it('maps a DB error during lookup to a 500', async () => {
      repo.findResponderForPasswordReset.mockRejectedValue(new Error('db'));
      await expect(request({ id: 'resp-1' })).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('verifyPasswordResetOtp', () => {
    const target = {
      id: 'resp-1',
      email: 'juan@example.com',
      m_number: '+639171234567',
    };

    const verify = (dto: Record<string, unknown>) =>
      service.verifyPasswordResetOtp(dtoOf<VerifyOtpDto>(dto));

    beforeEach(() => {
      repo.findResponderForPasswordReset.mockResolvedValue(target);
      redis.set.mockResolvedValue('OK');
      redis.del.mockResolvedValue(1);
      emailOtp.verify.mockResolvedValue(true);
      sms.verifyOtp.mockResolvedValue(undefined);
      counter(1);
    });

    it('requires exactly one identifier', async () => {
      await expect(verify({ otp_code: '123456' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('gives the generic invalid-code error for an unknown account', async () => {
      repo.findResponderForPasswordReset.mockResolvedValue(null);
      await expect(verify({ id: 'ghost', otp_code: '123456' })).rejects.toThrow(
        INVALID_CODE_MESSAGE,
      );
    });

    it('blocks guessing once the attempt cap is exceeded', async () => {
      execMock.mockReset();
      counter(RESET_MAX_VERIFY_ATTEMPTS + 1);

      await expect(
        verify({ id: 'resp-1', otp_code: '123456' }),
      ).rejects.toThrow(/Too many incorrect attempts/);
      expect(sms.verifyOtp).not.toHaveBeenCalled();
    });

    it('allows exactly the maximum number of attempts', async () => {
      execMock.mockReset();
      counter(RESET_MAX_VERIFY_ATTEMPTS);

      await expect(
        verify({ id: 'resp-1', otp_code: '123456' }),
      ).resolves.toBeDefined();
    });

    it('throws on a wrong email code and issues no token', async () => {
      emailOtp.verify.mockResolvedValue(false);

      await expect(
        verify({ email: 'juan@example.com', otp_code: '000000' }),
      ).rejects.toThrow(INVALID_CODE_MESSAGE);
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('propagates SMS verification failures and issues no token', async () => {
      sms.verifyOtp.mockRejectedValue(new BadRequestException('bad sms code'));

      await expect(
        verify({ m_number: '+639171234567', otp_code: '000000' }),
      ).rejects.toThrow('bad sms code');
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('verifies via email and issues a single-use reset token', async () => {
      const res = await verify({
        email: 'Juan@Example.com',
        otp_code: '123456',
      });

      expect(emailOtp.verify).toHaveBeenCalledWith(
        'juan@example.com',
        RESET_OTP_PURPOSE,
        '123456',
      );
      expect(res.resetToken).toMatch(/^[0-9a-f]{64}$/);
      expect(res.expiresIn).toBe(RESET_TOKEN_TTL_SECONDS);
      expect(redis.del).toHaveBeenCalledWith('pwreset:attempts:resp-1');
    });

    it('stores only a hash of the token, never the token itself', async () => {
      const res = await verify({ m_number: '+639171234567', otp_code: '1' });

      const [key, value, ex, ttl] = callArgs(redis.set) as [
        string,
        string,
        string,
        number,
      ];
      expect(key).toMatch(/^pwreset:token:[0-9a-f]{64}$/);
      expect(key).not.toContain(res.resetToken);
      expect(value).toBe('resp-1');
      expect(ex).toBe('EX');
      expect(ttl).toBe(RESET_TOKEN_TTL_SECONDS);
    });

    it('verifies via SMS to the phone on file when identified by id', async () => {
      await verify({ id: 'resp-1', otp_code: '123456' });
      expect(sms.verifyOtp).toHaveBeenCalledWith(target.m_number, '123456');
    });

    it('fails if the Redis counter returns a non-number', async () => {
      execMock.mockReset();
      execMock.mockResolvedValueOnce(null);

      await expect(
        verify({ id: 'resp-1', otp_code: '123456' }),
      ).rejects.toThrow('Redis counter failed');
    });
  });

  // -------------------------------------------------------------------------
  describe('resetPassword', () => {
    const dto = dtoOf<ResetPasswordDto>({
      reset_token: 'tok',
      new_password: 'N3w-Passw0rd!',
    });

    it('rejects an unknown or already-used token', async () => {
      redis.getdel.mockResolvedValue(null);

      await expect(service.resetPassword(dto)).rejects.toThrow(
        RESET_SESSION_EXPIRED_MESSAGE,
      );
      expect(bcryptHash).not.toHaveBeenCalled();
    });

    it('looks the token up by its hash and consumes it atomically', async () => {
      redis.getdel.mockResolvedValue(null);
      await service.resetPassword(dto).catch(() => undefined);

      const key = callArgs(redis.getdel)[0] as string;
      expect(key).toMatch(/^pwreset:token:[0-9a-f]{64}$/);
      expect(key).toBe(
        `pwreset:token:${createHash('sha256').update('tok').digest('hex')}`,
      );
    });

    it('hashes the new password and revokes sessions', async () => {
      redis.getdel.mockResolvedValue('resp-1');
      bcryptHash.mockResolvedValue('hashed');
      repo.resetPasswordAndRevokeSessions.mockResolvedValue(true);

      await expect(service.resetPassword(dto)).resolves.toBeUndefined();

      expect(bcryptHash).toHaveBeenCalledWith(dto.new_password, BCRYPT_ROUNDS);
      expect(repo.resetPasswordAndRevokeSessions).toHaveBeenCalledWith(
        'resp-1',
        'hashed',
      );
    });

    it('reports an expired session when no live account matched', async () => {
      redis.getdel.mockResolvedValue('resp-1');
      bcryptHash.mockResolvedValue('hashed');
      repo.resetPasswordAndRevokeSessions.mockResolvedValue(false);

      await expect(service.resetPassword(dto)).rejects.toThrow(
        RESET_SESSION_EXPIRED_MESSAGE,
      );
    });

    it('maps check/not-null violations to 400', async () => {
      redis.getdel.mockResolvedValue('resp-1');
      bcryptHash.mockResolvedValue('hashed');

      repo.resetPasswordAndRevokeSessions.mockRejectedValueOnce({
        code: PG_CHECK_VIOLATION,
      });
      await expect(service.resetPassword(dto)).rejects.toThrow(
        'Submitted data is invalid',
      );

      redis.getdel.mockResolvedValue('resp-1');
      repo.resetPasswordAndRevokeSessions.mockRejectedValueOnce({
        code: PG_NOT_NULL_VIOLATION,
      });
      await expect(service.resetPassword(dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it.each([
      ['users_m_number_key', 'Mobile number is already registered'],
      ['user_account_email_key', 'Email address is already registered'],
      [
        'user_identity_provider_key',
        'This social account is already registered',
      ],
      ['some_other_key', 'An account with these details already exists'],
    ])('maps unique violation on %s to a 409', async (constraint, message) => {
      redis.getdel.mockResolvedValue('resp-1');
      bcryptHash.mockResolvedValue('hashed');
      repo.resetPasswordAndRevokeSessions.mockRejectedValue({
        code: PG_UNIQUE_VIOLATION,
        constraint,
      });

      const err = await service.resetPassword(dto).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(messageOf(err)).toBe(message);
    });

    it('maps unknown DB errors to 500', async () => {
      redis.getdel.mockResolvedValue('resp-1');
      bcryptHash.mockResolvedValue('hashed');
      repo.resetPasswordAndRevokeSessions.mockRejectedValue(new Error('x'));

      await expect(service.resetPassword(dto)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe('changePassword', () => {
    const profile = {
      id: USER_ID,
      role: Role.RESPONDER,
      command_center_id: CC_ID,
    };

    beforeEach(() => {
      repo.getPasswordHash.mockResolvedValue('current-hash');
      bcryptCompare.mockResolvedValue(true);
      bcryptHash.mockResolvedValue('new-hash');
      repo.findProfileById.mockResolvedValue(profile);
      repo.updatePassword.mockResolvedValue(true);
      authService.generateTokens.mockResolvedValue({
        accessToken: 'a',
        refreshToken: 'r',
      });
    });

    it('changes the password and issues fresh tokens from the JWT subject', async () => {
      const tokens = await service.changePassword(USER_ID, 'old', 'new');

      expect(bcryptCompare).toHaveBeenCalledWith('old', 'current-hash');
      expect(bcryptHash).toHaveBeenCalledWith('new', BCRYPT_ROUNDS);
      expect(repo.updatePassword).toHaveBeenCalledWith(USER_ID, 'new-hash');
      expect(authService.generateTokens).toHaveBeenCalledWith(
        USER_ID,
        Role.RESPONDER,
        CC_ID,
      );
      expect(tokens).toEqual({ accessToken: 'a', refreshToken: 'r' });
    });

    it('401s for an account with no password (social-only)', async () => {
      repo.getPasswordHash.mockResolvedValue(null);
      await expect(
        service.changePassword(USER_ID, 'old', 'new'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('401s when the current password is wrong, writing nothing', async () => {
      bcryptCompare.mockResolvedValue(false);

      await expect(
        service.changePassword(USER_ID, 'wrong', 'new'),
      ).rejects.toThrow('Current password is incorrect.');
      expect(repo.updatePassword).not.toHaveBeenCalled();
    });

    it('400s when the new password equals the current one', async () => {
      await expect(
        service.changePassword(USER_ID, 'same', 'same'),
      ).rejects.toThrow(BadRequestException);
      expect(repo.updatePassword).not.toHaveBeenCalled();
    });

    it('404s for a soft-deleted account before writing anything', async () => {
      repo.findProfileById.mockResolvedValue(null);

      await expect(
        service.changePassword(USER_ID, 'old', 'new'),
      ).rejects.toThrow(NotFoundException);
      expect(repo.updatePassword).not.toHaveBeenCalled();
    });

    it('404s when the update affects no row, and issues no tokens', async () => {
      repo.updatePassword.mockResolvedValue(false);

      await expect(
        service.changePassword(USER_ID, 'old', 'new'),
      ).rejects.toThrow(NotFoundException);
      expect(authService.generateTokens).not.toHaveBeenCalled();
    });
  });
});

// ===========================================================================
// ResponderRepository
// ===========================================================================
describe('ResponderRepository', () => {
  let repository: ResponderRepository;
  const db = { query: jest.fn(), withTransaction: jest.fn() };
  const client = { query: jest.fn() };

  const loc = { latitude: 14.65, longitude: 120.97 };

  beforeEach(async () => {
    jest.clearAllMocks();
    db.withTransaction.mockImplementation(
      (fn: (c: typeof client) => Promise<unknown>) => fn(client),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        ResponderRepository,
        { provide: DatabaseService, useValue: db },
      ],
    }).compile();
    repository = moduleRef.get(ResponderRepository);
  });

  describe('createResponderProfile', () => {
    const userData = {
      f_name: 'Juan',
      l_name: 'Dela Cruz',
      m_name: null,
      email: 'juan@example.com',
      role: Role.RESPONDER,
      command_center_id: CC_ID,
    };

    it('inserts the account as pending_activation, then the r_profile row', async () => {
      client.query
        .mockResolvedValueOnce({ rows: [{ id: 'new-id' }] })
        .mockResolvedValueOnce({ rows: [] });

      const res = await repository.createResponderProfile(userData, {
        agency: AgencyTypeEnum.POLICE,
        call_sign: 'A-1',
        rank: REAL_RANK,
      });

      expect(res).toEqual({ id: 'new-id' });
      expect(client.query).toHaveBeenCalledTimes(2);
      expect(callArgs(client.query)[1]).toContain(
        AccountStatusEnum.PENDING_ACTIVATION,
      );
      expect(callArgs(client.query, 1)[1]).toEqual([
        'new-id',
        AgencyTypeEnum.POLICE,
        'A-1',
        REAL_RANK,
      ]);
    });

    it('skips the r_profile insert when no profile data is given (admin)', async () => {
      client.query.mockResolvedValueOnce({ rows: [{ id: 'admin-id' }] });

      const res = await repository.createResponderProfile({
        ...userData,
        role: Role.ADMIN,
      });

      expect(res).toEqual({ id: 'admin-id' });
      expect(client.query).toHaveBeenCalledTimes(1);
    });
  });

  describe('duty changes', () => {
    it('setOnDutyAvailability passes the geofence, states and shift end', async () => {
      const shiftEnd = new Date();
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.OFF_DUTY,
            distance_m: 12,
            updated: true,
          },
        ],
      });

      const res = await repository.setOnDutyAvailability(
        USER_ID,
        loc,
        shiftEnd,
      );

      expect(res).toEqual({ status: 'UPDATED', distance_meters: 12 });
      expect(callArgs(db.query)[1]).toEqual([
        USER_ID,
        loc.longitude,
        loc.latitude,
        Role.RESPONDER,
        AvailabilityStatusEnum.OFF_DUTY,
        AvailabilityStatusEnum.ON_DUTY,
        50,
        shiftEnd,
      ]);
    });

    it('setOffDutyAvailability swaps the states and clears the shift end', async () => {
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.ON_DUTY,
            distance_m: 5,
            updated: true,
          },
        ],
      });

      await repository.setOffDutyAvailability(USER_ID, loc);

      const params = callArgs(db.query)[1] as unknown[];
      expect(params[4]).toBe(AvailabilityStatusEnum.ON_DUTY);
      expect(params[5]).toBe(AvailabilityStatusEnum.OFF_DUTY);
      expect(params[7]).toBeNull();
    });

    it('returns NOT_FOUND when the target CTE is empty', async () => {
      db.query.mockResolvedValue({ rows: [] });
      await expect(
        repository.setOnDutyAvailability(USER_ID, loc),
      ).resolves.toEqual({ status: 'NOT_FOUND' });
    });

    it('returns INVALID_STATE when in the wrong state', async () => {
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.ON_DUTY,
            distance_m: 5,
            updated: false,
          },
        ],
      });
      await expect(
        repository.setOnDutyAvailability(USER_ID, loc),
      ).resolves.toEqual({
        status: 'INVALID_STATE',
        availability: AvailabilityStatusEnum.ON_DUTY,
      });
    });

    it('returns OUT_OF_RANGE when in the right state but beyond 50 m', async () => {
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.OFF_DUTY,
            distance_m: 51,
            updated: false,
          },
        ],
      });
      await expect(
        repository.setOnDutyAvailability(USER_ID, loc),
      ).resolves.toEqual({ status: 'OUT_OF_RANGE', distance_meters: 51 });
    });

    it('treats a lost race (in range, right state, not updated) as INVALID_STATE', async () => {
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.OFF_DUTY,
            distance_m: 10,
            updated: false,
          },
        ],
      });
      await expect(
        repository.setOnDutyAvailability(USER_ID, loc),
      ).resolves.toEqual({
        status: 'INVALID_STATE',
        availability: AvailabilityStatusEnum.OFF_DUTY,
      });
    });

    it('accepts exactly 50 m as in range', async () => {
      db.query.mockResolvedValue({
        rows: [
          {
            availability: AvailabilityStatusEnum.OFF_DUTY,
            distance_m: 50,
            updated: false,
          },
        ],
      });
      // In range + right state + not updated => race, not OUT_OF_RANGE.
      const res = await repository.setOnDutyAvailability(USER_ID, loc);
      expect(res.status).toBe('INVALID_STATE');
    });
  });

  describe('expireDueShifts', () => {
    it('returns the affected user ids', async () => {
      db.query.mockResolvedValue({
        rows: [{ user_id: 'a' }, { user_id: 'b' }],
      });
      await expect(repository.expireDueShifts()).resolves.toEqual(['a', 'b']);
    });
  });

  describe('findCommandCenterIdByUserId', () => {
    it('returns the id, or null when missing', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ command_center_id: CC_ID }] });
      await expect(
        repository.findCommandCenterIdByUserId(USER_ID),
      ).resolves.toBe(CC_ID);

      db.query.mockResolvedValueOnce({ rows: [] });
      await expect(
        repository.findCommandCenterIdByUserId(USER_ID),
      ).resolves.toBeNull();
    });
  });

  describe('password helpers', () => {
    it('getPasswordHash returns the hash or null', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ password_hash: 'h' }] });
      await expect(repository.getPasswordHash(USER_ID)).resolves.toBe('h');

      db.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.getPasswordHash(USER_ID)).resolves.toBeNull();

      db.query.mockResolvedValueOnce({ rows: [{ password_hash: null }] });
      await expect(repository.getPasswordHash(USER_ID)).resolves.toBeNull();
    });

    it('updatePassword is true only when exactly one row changed', async () => {
      db.query.mockResolvedValueOnce({ rowCount: 1 });
      await expect(repository.updatePassword(USER_ID, 'h')).resolves.toBe(true);

      db.query.mockResolvedValueOnce({ rowCount: 0 });
      await expect(repository.updatePassword(USER_ID, 'h')).resolves.toBe(
        false,
      );
    });
  });

  describe('findProfileById', () => {
    it('returns the row, or null when missing', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: USER_ID }] });
      await expect(repository.findProfileById(USER_ID)).resolves.toEqual({
        id: USER_ID,
      });

      db.query.mockResolvedValueOnce({ rows: [] });
      await expect(repository.findProfileById(USER_ID)).resolves.toBeNull();
    });
  });

  describe('updateUserAccount', () => {
    it('returns false without querying when the patch is empty', async () => {
      await expect(repository.updateUserAccount(USER_ID, {})).resolves.toBe(
        false,
      );
      expect(db.query).not.toHaveBeenCalled();
    });

    it('builds a parameterised update for m_number and phone_verified_at', async () => {
      db.query.mockResolvedValue({ rows: [{ id: USER_ID }] });
      const verified = new Date();

      const ok = await repository.updateUserAccount(USER_ID, {
        m_number: '+639171234567',
        phone_verified_at: verified,
      });

      expect(ok).toBe(true);
      const [sql, values] = callArgs(db.query) as [string, unknown[]];
      expect(sql).toContain('m_number = $1');
      expect(sql).toContain('phone_verified_at = $2');
      expect(sql).toContain('id = $3');
      expect(sql).toContain('role = $4');
      expect(values).toEqual([
        '+639171234567',
        verified,
        USER_ID,
        Role.RESPONDER,
      ]);
    });

    it('returns false when no row matched', async () => {
      db.query.mockResolvedValue({ rows: [] });
      await expect(
        repository.updateUserAccount(USER_ID, { m_number: '+639171234567' }),
      ).resolves.toBe(false);
    });
  });

  describe('findResponderForPasswordReset', () => {
    it.each([
      ['id', 'id = $1'],
      ['email', 'lower(email) = $1'],
      ['m_number', 'm_number = $1'],
    ] as const)('uses the right lookup clause for %s', async (kind, clause) => {
      db.query.mockResolvedValue({
        rows: [{ id: 'r', email: 'e', m_number: null }],
      });

      await repository.findResponderForPasswordReset({ kind, value: 'v' });

      const [sql, values] = callArgs(db.query) as [string, unknown[]];
      expect(sql).toContain(clause);
      expect(sql).toContain('deleted_at IS NULL');
      expect(sql).toContain('password_hash IS NOT NULL');
      expect(values).toEqual(['v', Role.RESPONDER, Role.ADMIN, Role.SUPER]);
    });

    it('returns null when nothing matches', async () => {
      db.query.mockResolvedValue({ rows: [] });
      await expect(
        repository.findResponderForPasswordReset({ kind: 'id', value: 'x' }),
      ).resolves.toBeNull();
    });
  });

  describe('resetPasswordAndRevokeSessions', () => {
    it('updates the hash and revokes sessions in one transaction', async () => {
      client.query
        .mockResolvedValueOnce({ rows: [{ id: 'r' }] })
        .mockResolvedValueOnce({ rows: [] });

      await expect(
        repository.resetPasswordAndRevokeSessions('r', 'hash'),
      ).resolves.toBe(true);

      expect(db.withTransaction).toHaveBeenCalledTimes(1);
      expect(client.query).toHaveBeenCalledTimes(2);
      expect(callArgs(client.query, 1)[0]).toContain('is_revoked = true');
      expect(callArgs(client.query, 1)[1]).toEqual(['r']);
    });

    it('does not revoke sessions when no live account matched', async () => {
      client.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        repository.resetPasswordAndRevokeSessions('r', 'hash'),
      ).resolves.toBe(false);
      expect(client.query).toHaveBeenCalledTimes(1);
    });
  });
});

// ===========================================================================
// RespondersController
// ===========================================================================
describe('RespondersController', () => {
  let controller: RespondersController;

  const svc = {
    createResponder: jest.fn(),
    getProfile: jest.fn(),
    updateProfile: jest.fn(),
    changePassword: jest.fn(),
    requestMnumberOtp: jest.fn(),
    verifyMnumberOtp: jest.fn(),
    requestPasswordResetOtp: jest.fn(),
    verifyPasswordResetOtp: jest.fn(),
    resetPassword: jest.fn(),
    goOnDuty: jest.fn(),
    goOffDuty: jest.fn(),
    getCurrentAvailability: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const moduleRef = await Test.createTestingModule({
      controllers: [RespondersController],
      providers: [{ provide: ResponderService, useValue: svc }],
    })
      .overrideGuard(JwtGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(RespondersController);
  });

  const req = (role: Role, command_center_id: string | null = null) =>
    ({ user: { sub: USER_ID, role, command_center_id } }) as never;

  describe('createResponder', () => {
    const dto = { email: 'a@b.com', command_center_id: 'body-cc' } as never;

    it('SUPER must supply command_center_id in the body', async () => {
      await expect(
        controller.createResponder(
          { email: 'a@b.com' } as never,
          req(Role.SUPER),
          USER_ID,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(svc.createResponder).not.toHaveBeenCalled();
    });

    it('SUPER uses the body command center', async () => {
      svc.createResponder.mockResolvedValue({ id: 'x' });

      await controller.createResponder(dto, req(Role.SUPER), USER_ID);

      expect(svc.createResponder).toHaveBeenCalledWith(dto, 'body-cc', USER_ID);
    });

    it('ADMIN uses the JWT command center and ignores the body', async () => {
      svc.createResponder.mockResolvedValue({ id: 'x' });

      await controller.createResponder(dto, req(Role.ADMIN, CC_ID), USER_ID);

      expect(svc.createResponder).toHaveBeenCalledWith(dto, CC_ID, USER_ID);
    });

    it('ADMIN without a command center is forbidden', async () => {
      await expect(
        controller.createResponder(dto, req(Role.ADMIN, null), USER_ID),
      ).rejects.toThrow(ForbiddenException);
      expect(svc.createResponder).not.toHaveBeenCalled();
    });
  });

  it('getProfile delegates with the JWT subject', async () => {
    svc.getProfile.mockResolvedValue({ id: USER_ID });
    await expect(controller.getProfile(USER_ID)).resolves.toEqual({
      id: USER_ID,
    });
    expect(svc.getProfile).toHaveBeenCalledWith(USER_ID);
  });

  it('updateProfile delegates', async () => {
    const dto = dtoOf<PatchResponderProfileDto>({});
    await controller.updateProfile(dto, USER_ID);
    expect(svc.updateProfile).toHaveBeenCalledWith(USER_ID, dto);
  });

  it('changePassword passes the subject and both passwords', async () => {
    svc.changePassword.mockResolvedValue({
      accessToken: 'a',
      refreshToken: 'r',
    });

    await controller.changePassword(
      { old_password: 'o', new_password: 'n' },
      USER_ID,
    );

    expect(svc.changePassword).toHaveBeenCalledWith(USER_ID, 'o', 'n');
  });

  it('mobile OTP endpoints delegate', async () => {
    const send = dtoOf<SendOtpDto>({ m_number: '+639171234567' });
    const verify = dtoOf<VerifyOtpDto>({
      m_number: '+639171234567',
      otp_code: '1',
    });

    await controller.requestMnumberOtp(send, USER_ID);
    await controller.verifyMnumberOtp(verify, USER_ID);

    expect(svc.requestMnumberOtp).toHaveBeenCalledWith(USER_ID, send);
    expect(svc.verifyMnumberOtp).toHaveBeenCalledWith(USER_ID, verify);
  });

  it('forgot-password endpoints delegate', async () => {
    const identity = dtoOf<PasswordResetIdentityDto>({
      email: 'a@b.com',
    });
    const verify = dtoOf<VerifyOtpDto>({
      email: 'a@b.com',
      otp_code: '1',
    });
    const reset = dtoOf<ResetPasswordDto>({
      reset_token: 't',
      new_password: 'p',
    });

    await controller.requestPasswordReset(identity);
    await controller.verifyPasswordResetOtp(verify);
    await controller.resetPassword(reset);

    expect(svc.requestPasswordResetOtp).toHaveBeenCalledWith(identity);
    expect(svc.verifyPasswordResetOtp).toHaveBeenCalledWith(verify);
    expect(svc.resetPassword).toHaveBeenCalledWith(reset);
  });

  it('duty endpoints delegate with the JWT subject', async () => {
    await controller.goOnDuty({ duration_minutes: 45 }, USER_ID);
    await controller.goOffDuty(USER_ID);
    await controller.getAvailability(USER_ID);

    expect(svc.goOnDuty).toHaveBeenCalledWith(USER_ID, 45);
    expect(svc.goOffDuty).toHaveBeenCalledWith(USER_ID);
    expect(svc.getCurrentAvailability).toHaveBeenCalledWith(USER_ID);
  });
});
