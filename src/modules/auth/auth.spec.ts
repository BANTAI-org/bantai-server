import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';

import { AuthService } from './auth.service';
import { AuthRepository } from './auth.repository';
import { EmailService } from '../email/email.service';
import { GoogleService } from './providers/google.service';
import { AuthProviderEnum } from '../responders/enums/auth-provider.enum';
import { AccountStatusEnum } from './enums/account-status.enum';
import { Role } from '../../common/enums/role-enum';
import { UserAuthRow } from './interfaces/user-auth-row.interface';
import { LinkGoogleSsoDto } from './dto/google-sso.dto';

jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

const bcryptMock = bcrypt as unknown as {
  compare: jest.Mock<Promise<boolean>, [string, string]>;
  hash: jest.Mock<Promise<string>, [string, number]>;
};

const FIXED_USER_ID = '11111111-1111-1111-1111-111111111111';
const OTHER_USER_ID = '22222222-2222-2222-2222-222222222222';
const ACCOUNT_EMAIL = 'alice@example.com';
const GOOGLE_ID = 'google-sub-abc123';

const CONFIG_MAP: Record<string, string> = {
  JWT_SECRET: 'test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret',
  JWT_EXPIRATION: '15m',
  JWT_REFRESH_EXPIRATION: '7d',
  ACTIVATION_TOKEN_EXPIRATION: '1h',
  PASSWORD_RESET_TOKEN_EXPIRATION: '1h',
};

function makeUser(overrides: Partial<UserAuthRow> = {}): UserAuthRow {
  return {
    id: FIXED_USER_ID,
    email: ACCOUNT_EMAIL,
    password_hash: '$2b$12$deadbeefdeadbeefdeadbeef',
    must_change_password: false,
    role: Role.DRIVER,
    account_status: AccountStatusEnum.ACTIVE,
    deleted_at: null,
    command_center_id: null,
    ...overrides,
  };
}

interface VerifiedGoogle {
  googleId: string;
  email: string;
}

function makeVerifiedGoogle(
  overrides: Partial<VerifiedGoogle> = {},
): VerifiedGoogle {
  return { googleId: GOOGLE_ID, email: ACCOUNT_EMAIL, ...overrides };
}

function makeLinkDto(
  overrides: Partial<LinkGoogleSsoDto> = {},
): LinkGoogleSsoDto {
  return {
    idToken: 'google-id-token',
    email: ACCOUNT_EMAIL,
    ...overrides,
  };
}

/**
 * Mirrors AuthService.hashToken so token-hash assertions stay readable.
 */
function sha256(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

describe('AuthService', () => {
  let service: AuthService;

  const repo = {
    findUserById: jest.fn(),
    findUserByEmail: jest.fn(),
    findUserBySocialIdentity: jest.fn(),
    linkUserIdentity: jest.fn(),
    unlinkUserIdentity: jest.fn(),
    getUserAuthSummary: jest.fn(),
    findUserByRefreshTokenHash: jest.fn(),
    atomicSession: jest.fn(),
    createSession: jest.fn(),
    updateIdentityLastSignIn: jest.fn(),
    deleteSessionByHash: jest.fn(),
    checkUserActivationState: jest.fn(),
    getAccountStatus: jest.fn(),
    updatePassword: jest.fn(),
    getPassword: jest.fn(),
    findLiveTokenWithUser: jest.fn(),
    replaceAccountActionToken: jest.fn(),
    consumeTokenAndSetPassword: jest.fn(),
  };

  const jwt = {
    signAsync: jest.fn(),
    verifyAsync: jest.fn(),
  };

  const cfg = {
    get: jest.fn(),
    getOrThrow: jest.fn(),
  };

  const email = {
    sendActivationEmail: jest.fn(),
    sendPasswordResetEmail: jest.fn(),
  };

  const google = {
    verifyIdToken: jest.fn(),
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: AuthRepository, useValue: repo },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: cfg },
        { provide: EmailService, useValue: email },
        { provide: GoogleService, useValue: google },
      ],
    }).compile();

    service = moduleRef.get(AuthService);
  });

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks) — clearAllMocks leaves previously
    // set mockResolvedValue/mockImplementation in place, which would leak
    // one test's setup into the next.
    jest.resetAllMocks();

    cfg.getOrThrow.mockImplementation((key: string) => {
      const value = CONFIG_MAP[key];
      if (!value) throw new Error(`Missing test config: ${key}`);
      return value;
    });
    cfg.get.mockImplementation((key: string, defaultValue?: unknown) => {
      return CONFIG_MAP[key] ?? defaultValue;
    });

    jwt.signAsync.mockImplementation((payload: Record<string, unknown>) =>
      Promise.resolve(
        payload && typeof payload === 'object' && 'role' in payload
          ? 'fake-access-token'
          : 'fake-refresh-token',
      ),
    );
    jwt.verifyAsync.mockResolvedValue(undefined);

    repo.createSession.mockResolvedValue(undefined);
    repo.atomicSession.mockResolvedValue(undefined);
    repo.updateIdentityLastSignIn.mockResolvedValue(undefined);
  });

  // ------------------------------------------------------------------
  // manualLogin
  // ------------------------------------------------------------------
  describe('manualLogin', () => {
    it('issues tokens on valid credentials', async () => {
      repo.findUserByEmail.mockResolvedValue(makeUser());
      bcryptMock.compare.mockResolvedValue(true);

      const result = await service.manualLogin({
        email: ACCOUNT_EMAIL,
        password: 'correct-password',
      });

      expect(repo.findUserByEmail).toHaveBeenCalledWith(ACCOUNT_EMAIL);
      expect(bcryptMock.compare).toHaveBeenCalledWith(
        'correct-password',
        expect.any(String),
      );
      expect(repo.createSession).toHaveBeenCalledWith(
        FIXED_USER_ID,
        expect.any(String),
        expect.any(Date),
        Role.DRIVER,
      );
      expect(result).toEqual({
        accessToken: 'fake-access-token',
        refreshToken: 'fake-refresh-token',
      });
    });

    it('rejects unknown email with the same generic message as bad password', async () => {
      repo.findUserByEmail.mockResolvedValue(null);

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'x' }),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid email or password.'),
      );
    });

    it('rejects soft-deleted accounts', async () => {
      repo.findUserByEmail.mockResolvedValue(
        makeUser({ deleted_at: new Date() }),
      );

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'x' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects accounts whose password_hash is falsy (defensive guard)', async () => {
      // The interface types password_hash as non-null string. An empty string
      // is the only falsy value a caller could still hand in at runtime, so
      // it's what we use to exercise the `if (!user.password_hash)` guard.
      repo.findUserByEmail.mockResolvedValue(makeUser({ password_hash: '' }));

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'x' }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects incorrect password', async () => {
      repo.findUserByEmail.mockResolvedValue(makeUser());
      bcryptMock.compare.mockResolvedValue(false);

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'wrong' }),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid email or password.'),
      );
    });

    it('rejects deactivated accounts (valid password)', async () => {
      repo.findUserByEmail.mockResolvedValue(
        makeUser({ account_status: AccountStatusEnum.DEACTIVATED }),
      );
      bcryptMock.compare.mockResolvedValue(true);

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'correct' }),
      ).rejects.toThrow(
        new UnauthorizedException('Invalid email or password.'),
      );
    });

    it('wraps unexpected repo errors as 500', async () => {
      repo.findUserByEmail.mockRejectedValue(new Error('db down'));

      await expect(
        service.manualLogin({ email: ACCOUNT_EMAIL, password: 'x' }),
      ).rejects.toThrow(
        new InternalServerErrorException('Authentication failed.'),
      );
    });
  });

  // ------------------------------------------------------------------
  // linkGoogleAccount — the new feature
  // ------------------------------------------------------------------
  describe('linkGoogleAccount', () => {
    it('links Google when account email and Google email both match', async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(null);
      repo.linkUserIdentity.mockResolvedValue(undefined);

      const result = await service.linkGoogleAccount(
        FIXED_USER_ID,
        makeLinkDto(),
      );

      expect(repo.findUserById).toHaveBeenCalledWith(FIXED_USER_ID);
      expect(google.verifyIdToken).toHaveBeenCalledWith('google-id-token');
      expect(repo.findUserBySocialIdentity).toHaveBeenCalledWith(
        GOOGLE_ID,
        AuthProviderEnum.GOOGLE,
      );
      expect(repo.linkUserIdentity).toHaveBeenCalledWith(
        FIXED_USER_ID,
        AuthProviderEnum.GOOGLE,
        GOOGLE_ID,
        ACCOUNT_EMAIL,
      );
      expect(result).toEqual({
        message: 'Google account linked successfully.',
      });
    });

    it('compares emails case-insensitively and ignores whitespace', async () => {
      repo.findUserById.mockResolvedValue(
        makeUser({ email: 'Alice@Example.com' }),
      );
      google.verifyIdToken.mockResolvedValue(
        makeVerifiedGoogle({ email: 'alice@example.com' }),
      );
      repo.findUserBySocialIdentity.mockResolvedValue(null);
      repo.linkUserIdentity.mockResolvedValue(undefined);

      await expect(
        service.linkGoogleAccount(
          FIXED_USER_ID,
          makeLinkDto({ email: '  ALICE@EXAMPLE.COM  ' }),
        ),
      ).resolves.toBeDefined();

      expect(repo.linkUserIdentity).toHaveBeenCalled();
    });

    it('throws 404 when the signed-in account no longer exists', async () => {
      repo.findUserById.mockResolvedValue(null);

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(new NotFoundException('Account not found.'));
    });

    it('throws 401 when the account was soft-deleted mid-session', async () => {
      repo.findUserById.mockResolvedValue(makeUser({ deleted_at: new Date() }));

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(
        new UnauthorizedException('Account has been deactivated.'),
      );

      expect(google.verifyIdToken).not.toHaveBeenCalled();
    });

    it('rejects if DTO email does not match the account email', async () => {
      repo.findUserById.mockResolvedValue(makeUser());

      await expect(
        service.linkGoogleAccount(
          FIXED_USER_ID,
          makeLinkDto({ email: 'bob@example.com' }),
        ),
      ).rejects.toThrow(BadRequestException);

      expect(google.verifyIdToken).not.toHaveBeenCalled();
      expect(repo.linkUserIdentity).not.toHaveBeenCalled();
    });

    it("rejects if Google's verified email does not match the account email", async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(
        makeVerifiedGoogle({ email: 'attacker@gmail.com' }),
      );

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(BadRequestException);

      expect(repo.findUserBySocialIdentity).not.toHaveBeenCalled();
      expect(repo.linkUserIdentity).not.toHaveBeenCalled();
    });

    it('rejects with 409 when the Google identity is already linked to this same user', async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(
        makeUser({ id: FIXED_USER_ID }),
      );

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(
        new ConflictException(
          'This account is already linked to your profile.',
        ),
      );

      expect(repo.linkUserIdentity).not.toHaveBeenCalled();
    });

    it('rejects with 409 when the Google identity is already linked to a different user', async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(
        makeUser({ id: OTHER_USER_ID }),
      );

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(
        new ConflictException(
          'This social account is already linked to another user.',
        ),
      );

      expect(repo.linkUserIdentity).not.toHaveBeenCalled();
    });

    it('maps unique_violation race (23505) to 409, not 500', async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(null);
      repo.linkUserIdentity.mockRejectedValue(
        Object.assign(new Error('duplicate key value'), { code: '23505' }),
      );

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(
        new ConflictException('This account is already linked.'),
      );
    });

    it('wraps other DB errors as 500 InternalServerError', async () => {
      repo.findUserById.mockResolvedValue(makeUser());
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(null);
      repo.linkUserIdentity.mockRejectedValue(new Error('connection reset'));

      await expect(
        service.linkGoogleAccount(FIXED_USER_ID, makeLinkDto()),
      ).rejects.toThrow(
        new InternalServerErrorException('Failed to link identity provider.'),
      );
    });
  });

  // ------------------------------------------------------------------
  // linkSocialAccount — delegates to the same linkVerifiedIdentity path
  // ------------------------------------------------------------------
  describe('linkSocialAccount', () => {
    it('rejects LOCAL provider outright', async () => {
      await expect(
        service.linkSocialAccount(
          FIXED_USER_ID,
          AuthProviderEnum.LOCAL,
          'ignored',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(google.verifyIdToken).not.toHaveBeenCalled();
    });

    it('links a Google identity for a fresh user', async () => {
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(null);
      repo.linkUserIdentity.mockResolvedValue(undefined);

      await service.linkSocialAccount(
        FIXED_USER_ID,
        AuthProviderEnum.GOOGLE,
        'google-id-token',
      );

      expect(repo.linkUserIdentity).toHaveBeenCalledWith(
        FIXED_USER_ID,
        AuthProviderEnum.GOOGLE,
        GOOGLE_ID,
        ACCOUNT_EMAIL,
      );
    });

    it('rejects unsupported providers', async () => {
      await expect(
        service.linkSocialAccount(
          FIXED_USER_ID,
          'apple' as AuthProviderEnum,
          'ignored',
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ------------------------------------------------------------------
  // unlinkSocialAccount
  // ------------------------------------------------------------------
  describe('unlinkSocialAccount', () => {
    it('rejects LOCAL', async () => {
      await expect(
        service.unlinkSocialAccount(FIXED_USER_ID, AuthProviderEnum.LOCAL),
      ).rejects.toThrow(BadRequestException);
    });

    it('blocks unlinking when it is the only sign-in method', async () => {
      repo.getUserAuthSummary.mockResolvedValue({
        hasPassword: false,
        linkedProvidersCount: 1,
      });

      await expect(
        service.unlinkSocialAccount(FIXED_USER_ID, AuthProviderEnum.GOOGLE),
      ).rejects.toThrow(BadRequestException);

      expect(repo.unlinkUserIdentity).not.toHaveBeenCalled();
    });

    it('allows unlinking when a password exists', async () => {
      repo.getUserAuthSummary.mockResolvedValue({
        hasPassword: true,
        linkedProvidersCount: 1,
      });
      repo.unlinkUserIdentity.mockResolvedValue(true);

      await expect(
        service.unlinkSocialAccount(FIXED_USER_ID, AuthProviderEnum.GOOGLE),
      ).resolves.toBeUndefined();
    });

    it('allows unlinking when another provider is still linked', async () => {
      repo.getUserAuthSummary.mockResolvedValue({
        hasPassword: false,
        linkedProvidersCount: 2,
      });
      repo.unlinkUserIdentity.mockResolvedValue(true);

      await expect(
        service.unlinkSocialAccount(FIXED_USER_ID, AuthProviderEnum.GOOGLE),
      ).resolves.toBeUndefined();
    });

    it('throws 404 when no identity was unlinked', async () => {
      repo.getUserAuthSummary.mockResolvedValue({
        hasPassword: true,
        linkedProvidersCount: 1,
      });
      repo.unlinkUserIdentity.mockResolvedValue(false);

      await expect(
        service.unlinkSocialAccount(FIXED_USER_ID, AuthProviderEnum.GOOGLE),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ------------------------------------------------------------------
  // refreshToken
  // ------------------------------------------------------------------
  describe('refreshToken', () => {
    const RAW = 'some-refresh-token';
    const HASH = sha256(RAW);

    it('rejects if the refresh JWT signature is invalid', async () => {
      jwt.verifyAsync.mockRejectedValue(new Error('bad sig'));

      await expect(service.refreshToken(RAW)).rejects.toThrow(
        new UnauthorizedException('Invalid or expired refresh token.'),
      );

      expect(repo.findUserByRefreshTokenHash).not.toHaveBeenCalled();
    });

    it('rejects if no matching live session exists', async () => {
      jwt.verifyAsync.mockResolvedValue(undefined);
      repo.findUserByRefreshTokenHash.mockResolvedValue(null);

      await expect(service.refreshToken(RAW)).rejects.toThrow(
        new UnauthorizedException('Invalid session.'),
      );
    });

    it('rotates the refresh session and returns new tokens', async () => {
      jwt.verifyAsync.mockResolvedValue(undefined);
      repo.findUserByRefreshTokenHash.mockResolvedValue(makeUser());

      const result = await service.refreshToken(RAW);

      expect(repo.findUserByRefreshTokenHash).toHaveBeenCalledWith(HASH);
      expect(repo.atomicSession).toHaveBeenCalledWith(
        FIXED_USER_ID,
        HASH,
        expect.any(String),
        expect.any(Date),
        Role.DRIVER,
      );
      expect(result).toEqual({
        accessToken: 'fake-access-token',
        refreshToken: 'fake-refresh-token',
      });
    });
  });

  // ------------------------------------------------------------------
  // googleLogin (returning identity → tokens)
  // ------------------------------------------------------------------
  describe('googleLogin', () => {
    it('issues tokens for a linked identity', async () => {
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(makeUser());

      const result = await service.googleLogin('google-id-token');

      expect(repo.updateIdentityLastSignIn).toHaveBeenCalledWith(
        FIXED_USER_ID,
        AuthProviderEnum.GOOGLE,
        GOOGLE_ID,
      );
      expect(repo.createSession).toHaveBeenCalled();
      expect(result).toEqual({
        accessToken: 'fake-access-token',
        refreshToken: 'fake-refresh-token',
      });
    });

    it('rejects unregistered Google identities with 404', async () => {
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(null);

      await expect(service.googleLogin('google-id-token')).rejects.toThrow(
        new NotFoundException('Account not found.'),
      );
    });

    it('rejects soft-deleted users with 401', async () => {
      google.verifyIdToken.mockResolvedValue(makeVerifiedGoogle());
      repo.findUserBySocialIdentity.mockResolvedValue(
        makeUser({ deleted_at: new Date() }),
      );

      await expect(service.googleLogin('google-id-token')).rejects.toThrow(
        new UnauthorizedException('Account deactivated.'),
      );
    });
  });

  // ------------------------------------------------------------------
  // logout
  // ------------------------------------------------------------------
  describe('logout', () => {
    it('deletes the session by hash', async () => {
      repo.deleteSessionByHash.mockResolvedValue(true);

      await service.logout('some-refresh-token');

      expect(repo.deleteSessionByHash).toHaveBeenCalledWith(
        sha256('some-refresh-token'),
      );
    });

    it('wraps DB errors as 500', async () => {
      repo.deleteSessionByHash.mockRejectedValue(new Error('db down'));

      await expect(service.logout('some-refresh-token')).rejects.toThrow(
        new InternalServerErrorException('Logout failed.'),
      );
    });
  });
});
