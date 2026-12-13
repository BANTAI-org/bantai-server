import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
import ms from 'ms';
import { AppModule } from '../../../src/app.module';
import { AuthService } from '../../../src/modules/auth/auth.service';
import { DatabaseService } from '../../../src/database/database.service';
import { Role } from '../../../src/common/enums/role-enum';
import { AccountStatusEnum } from '../../../src/modules/auth/enums/account-status.enum';
import { JwtPayload } from '../../../src/modules/auth/interfaces/jwt-payload.interface';

const sha256 = (value: string): string =>
  crypto.createHash('sha256').update(value).digest('hex');

describe('AuthService - Manual Login (Integration)', () => {
  let moduleRef: TestingModule;
  let authService: AuthService;
  let db: DatabaseService;
  let jwtService: JwtService;
  let configService: ConfigService;

  const PASSWORD = 'CorrectHorse!Battery9';
  const createdUserIds: string[] = [];
  const createdCommandCenterIds: string[] = [];

  // A role that is neither SUPER nor DRIVER (admin/responder need a CC).
  const NON_SUPER_ROLE = Object.values(Role).find(
    (r) => r !== Role.SUPER && r !== Role.DRIVER,
  );

  async function seedCommandCenter(): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO command_center (name, type, branch, location)
       VALUES (
         $1,
         (enum_range(NULL::cc_type))[1],
         'Test Branch',
         ST_SetSRID(ST_MakePoint(121.0, 14.6), 4326)::geography
       )
       RETURNING id`,
      [`it-cc-${randomUUID()}`],
    );
    createdCommandCenterIds.push(rows[0].id);
    return rows[0].id;
  }

  async function seedUser(
    overrides: {
      email?: string;
      passwordHash?: string | null;
      role?: Role;
      accountStatus?: AccountStatusEnum;
      deletedAt?: Date | null;
      commandCenterId?: string | null;
    } = {},
  ) {
    const email = overrides.email ?? `it-${randomUUID()}@example.com`;
    const passwordHash =
      overrides.passwordHash === undefined
        ? await bcrypt.hash(PASSWORD, 4)
        : overrides.passwordHash;

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, password_hash, role, account_status,
          deleted_at, command_center_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        'Test',
        'User',
        email,
        passwordHash,
        overrides.role ?? Role.SUPER,
        overrides.accountStatus ?? AccountStatusEnum.ACTIVE,
        overrides.deletedAt ?? null,
        overrides.commandCenterId ?? null,
      ],
    );

    createdUserIds.push(rows[0].id);
    return { id: rows[0].id, email };
  }

  async function getSessions(userId: string) {
    const { rows } = await db.query<{
      refresh_token_hash: string;
      expires_at: Date;
      is_revoked: boolean;
    }>(
      `SELECT refresh_token_hash, expires_at, is_revoked
       FROM user_session
       WHERE user_id = $1`,
      [userId],
    );
    return rows;
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    authService = moduleRef.get(AuthService);
    db = moduleRef.get(DatabaseService);
    jwtService = moduleRef.get(JwtService, { strict: false });
    configService = moduleRef.get(ConfigService);

    const dbName = configService.getOrThrow<string>('DB_DATABASE');
    if (!dbName.endsWith('_test')) {
      throw new Error(`Refusing to run integration tests against "${dbName}"`);
    }
  });

  afterEach(async () => {
    // Users first: user_account.command_center_id is ON DELETE RESTRICT.
    // user_session has ON DELETE CASCADE, so deleting users covers sessions.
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

  // ==================================================================
  // Login success paths
  // ==================================================================
  describe('Login success', () => {
    it('authenticates valid credentials and persists session/refresh token state', async () => {
      const user = await seedUser();

      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      expect(tokens.accessToken).toEqual(expect.any(String));
      expect(tokens.refreshToken).toEqual(expect.any(String));

      const accessPayload = await jwtService.verifyAsync<JwtPayload>(
        tokens.accessToken,
        { secret: configService.getOrThrow<string>('JWT_SECRET') },
      );
      expect(accessPayload.sub).toBe(user.id);
      expect(accessPayload.role).toBe(Role.SUPER);
      expect(accessPayload.command_center_id).toBeUndefined();

      const sessions = await getSessions(user.id);
      expect(sessions).toHaveLength(1);
      // The DB stores the SHA-256 hash, never the raw token.
      expect(sessions[0].refresh_token_hash).toBe(sha256(tokens.refreshToken));
      expect(sessions[0].refresh_token_hash).not.toBe(tokens.refreshToken);
      // Format check: SHA-256 hex output.
      expect(sessions[0].refresh_token_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(sessions[0].is_revoked).toBe(false);
      expect(new Date(sessions[0].expires_at).getTime()).toBeGreaterThan(
        Date.now(),
      );
    });

    it('includes command_center_id in the access token for non-SUPER users', async () => {
      const commandCenterId = await seedCommandCenter();
      const user = await seedUser({
        role: NON_SUPER_ROLE,
        commandCenterId,
      });

      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      const payload = await jwtService.verifyAsync<JwtPayload>(
        tokens.accessToken,
        { secret: configService.getOrThrow<string>('JWT_SECRET') },
      );
      expect(payload.sub).toBe(user.id);
      expect(payload.role).toBe(NON_SUPER_ROLE);
      expect(payload.command_center_id).toBe(commandCenterId);
    });

    it('omits command_center_id from the access token for drivers', async () => {
      const user = await seedUser({ role: Role.DRIVER });

      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      const payload = await jwtService.verifyAsync<JwtPayload>(
        tokens.accessToken,
        { secret: configService.getOrThrow<string>('JWT_SECRET') },
      );
      expect(payload.sub).toBe(user.id);
      expect(payload.role).toBe(Role.DRIVER);
      expect(payload.command_center_id).toBeUndefined();
    });
  });

  // ==================================================================
  // Login failure — credential checks
  // ==================================================================
  describe('Login failure — credentials', () => {
    it('rejects invalid password without creating a session', async () => {
      const user = await seedUser();

      await expect(
        authService.manualLogin({
          email: user.email,
          password: 'wrong-password',
        }),
      ).rejects.toThrow(UnauthorizedException);

      expect(await getSessions(user.id)).toHaveLength(0);
    });

    it('rejects an unknown email', async () => {
      await expect(
        authService.manualLogin({
          email: `missing-${randomUUID()}@example.com`,
          password: PASSWORD,
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects an active driver with no local password', async () => {
      // chck_auth_requirements allows an active driver with no password.
      // The service still refuses to grant a password-based session.
      const user = await seedUser({
        role: Role.DRIVER,
        passwordHash: null,
        accountStatus: AccountStatusEnum.ACTIVE,
      });

      await expect(
        authService.manualLogin({ email: user.email, password: PASSWORD }),
      ).rejects.toThrow(UnauthorizedException);

      expect(await getSessions(user.id)).toHaveLength(0);
    });
  });

  // ==================================================================
  // Login failure — account status
  // ==================================================================
  describe('Login failure — account status', () => {
    it('rejects a soft-deleted account without creating a session', async () => {
      const user = await seedUser({ deletedAt: new Date() });

      await expect(
        authService.manualLogin({ email: user.email, password: PASSWORD }),
      ).rejects.toThrow(UnauthorizedException);

      expect(await getSessions(user.id)).toHaveLength(0);
    });

    it('rejects a pending-activation account', async () => {
      const user = await seedUser({
        role: Role.SUPER,
        passwordHash: null,
        accountStatus: AccountStatusEnum.PENDING_ACTIVATION,
      });

      await expect(
        authService.manualLogin({ email: user.email, password: PASSWORD }),
      ).rejects.toThrow(UnauthorizedException);

      expect(await getSessions(user.id)).toHaveLength(0);
    });

    it('rejects a deactivated account (status, not soft-delete)', async () => {
      const user = await seedUser({
        accountStatus: AccountStatusEnum.DEACTIVATED,
      });

      await expect(
        authService.manualLogin({ email: user.email, password: PASSWORD }),
      ).rejects.toThrow(UnauthorizedException);

      expect(await getSessions(user.id)).toHaveLength(0);
    });
  });

  // ==================================================================
  // Email normalization (post-003 unique index alignment)
  // ==================================================================
  describe('Email normalization', () => {
    it('accepts a case-varied email (case-insensitive lookup)', async () => {
      // findUserByEmail uses lower(email) = $1 to align with the
      // uq_user_account_email_lower partial index from migration 003.
      // This test guards that the fix stays in place — a regression to
      // `email = $1` would reject this request.
      const user = await seedUser({
        email: `it-${randomUUID()}@example.com`,
      });

      const tokens = await authService.manualLogin({
        email: user.email.toUpperCase(),
        password: PASSWORD,
      });

      expect(tokens.accessToken).toEqual(expect.any(String));
      expect(await getSessions(user.id)).toHaveLength(1);
    });

    it('accepts an email with leading and trailing whitespace', async () => {
      // findUserByEmail trims on the parameter side. Proves a pasted
      // " alice@example.com " doesn't turn into a confusing 401.
      const user = await seedUser();

      const tokens = await authService.manualLogin({
        email: `   ${user.email}   `,
        password: PASSWORD,
      });

      expect(tokens.accessToken).toEqual(expect.any(String));
      expect(await getSessions(user.id)).toHaveLength(1);
    });

    it('finds the live account when a soft-deleted account shares the same lower(email)', async () => {
      // Migration 003 only enforces uniqueness over LIVE rows
      // (lower(email) WHERE deleted_at IS NULL). A soft-deleted account
      // and a live one CAN coexist with the same lower(email). Login
      // must hit the live row — filter `deleted_at IS NULL` in
      // findUserByEmail is the guard.
      const sharedEmail = `collision-${randomUUID()}@example.com`;

      const deleted = await seedUser({
        email: sharedEmail.toUpperCase(),
        deletedAt: new Date(),
      });
      const live = await seedUser({
        email: sharedEmail.toLowerCase(),
      });

      const tokens = await authService.manualLogin({
        email: sharedEmail.toLowerCase(),
        password: PASSWORD,
      });

      expect(tokens.accessToken).toEqual(expect.any(String));

      // Session belongs to the live row; the deleted row never got one.
      expect(await getSessions(live.id)).toHaveLength(1);
      expect(await getSessions(deleted.id)).toHaveLength(0);
    });
  });

  // ==================================================================
  // Session lifecycle (migrations 001, 013)
  // ==================================================================
  describe('Session lifecycle', () => {
    it('keeps multiple sessions for SUPER users on repeated logins', async () => {
      const user = await seedUser({ role: Role.SUPER });
      const creds = { email: user.email, password: PASSWORD };

      const first = await authService.manualLogin(creds);
      const second = await authService.manualLogin(creds);

      expect(first.refreshToken).not.toBe(second.refreshToken);
      expect(await getSessions(user.id)).toHaveLength(2);
    });

    it('keeps only one session for non-SUPER users on repeated logins', async () => {
      const commandCenterId = await seedCommandCenter();
      const user = await seedUser({
        role: NON_SUPER_ROLE,
        commandCenterId,
      });
      const creds = { email: user.email, password: PASSWORD };

      const first = await authService.manualLogin(creds);
      const second = await authService.manualLogin(creds);

      const sessions = await getSessions(user.id);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].refresh_token_hash).toBe(sha256(second.refreshToken));
      expect(sessions[0].refresh_token_hash).not.toBe(
        sha256(first.refreshToken),
      );
    });

    it('revokes sessions when the account is soft-deleted', async () => {
      // Guarded by trg_revoke_sessions_on_soft_delete (migration 001).
      const user = await seedUser();
      await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      expect((await getSessions(user.id))[0].is_revoked).toBe(false);

      await db.query(
        `UPDATE user_account SET deleted_at = now() WHERE id = $1`,
        [user.id],
      );

      const sessions = await getSessions(user.id);
      expect(sessions).toHaveLength(1); // revoke, not delete
      expect(sessions[0].is_revoked).toBe(true);
    });

    it('revokes sessions when the account is deactivated', async () => {
      // Guarded by trg_revoke_sessions_on_deactivation (migration 013).
      const user = await seedUser({ role: Role.SUPER });
      await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      expect((await getSessions(user.id))[0].is_revoked).toBe(false);

      await db.query(
        `UPDATE user_account SET account_status = 'deactivated'
         WHERE id = $1`,
        [user.id],
      );

      const sessions = await getSessions(user.id);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].is_revoked).toBe(true);
    });
  });

  // ==================================================================
  // Token security
  // ==================================================================
  describe('Token security', () => {
    it('access token expires in JWT_EXPIRATION', async () => {
      const user = await seedUser();
      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      const decoded = await jwtService.verifyAsync<{
        exp: number;
        iat: number;
      }>(tokens.accessToken, {
        secret: configService.getOrThrow<string>('JWT_SECRET'),
      });

      // Cast matches AuthService.signTokens — the config value is a
      // plain string, but ms's typings want its branded StringValue.
      const expectedSec =
        ms(
          configService.getOrThrow<string>('JWT_EXPIRATION') as ms.StringValue,
        ) / 1000;
      expect(decoded.exp - decoded.iat).toBe(expectedSec);
    });

    it('session expires_at is JWT_REFRESH_EXPIRATION from now', async () => {
      const user = await seedUser();
      await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      const sessions = await getSessions(user.id);
      // Cast matches AuthService.signTokens — the config value is a
      // plain string, but ms's typings want its branded StringValue.
      const expectedSec =
        ms(
          configService.getOrThrow<string>(
            'JWT_REFRESH_EXPIRATION',
          ) as ms.StringValue,
        ) / 1000;
      const actualSec =
        (new Date(sessions[0].expires_at).getTime() - Date.now()) / 1000;

      // Within a few seconds (clock + bcrypt + query latency).
      expect(Math.abs(actualSec - expectedSec)).toBeLessThan(5);
    });

    it('access token does not verify with the refresh secret', async () => {
      const user = await seedUser();
      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      await expect(
        jwtService.verifyAsync(tokens.accessToken, {
          secret: configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        }),
      ).rejects.toThrow();
    });

    it('refresh token does not verify with the access secret', async () => {
      const user = await seedUser();
      const tokens = await authService.manualLogin({
        email: user.email,
        password: PASSWORD,
      });

      await expect(
        jwtService.verifyAsync(tokens.refreshToken, {
          secret: configService.getOrThrow<string>('JWT_SECRET'),
        }),
      ).rejects.toThrow();
    });

    it('generates a unique jti for every refresh token', async () => {
      // signTokens attaches a fresh randomUUID() jti per refresh token;
      // this guards against accidentally reusing one.
      const user = await seedUser({ role: Role.SUPER });
      const creds = { email: user.email, password: PASSWORD };

      const first = await authService.manualLogin(creds);
      const second = await authService.manualLogin(creds);

      const decodeJti = (token: string) =>
        jwtService.verifyAsync<{ jti: string }>(token, {
          secret: configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        });

      const p1 = await decodeJti(first.refreshToken);
      const p2 = await decodeJti(second.refreshToken);

      expect(p1.jti).toEqual(expect.any(String));
      expect(p2.jti).toEqual(expect.any(String));
      expect(p1.jti).not.toBe(p2.jti);
    });
  });

  // ==================================================================
  // DB constraint alignment (defense-in-depth)
  // ==================================================================
  describe('DB constraint alignment', () => {
    // These tests prove the service's assumptions about the DB schema
    // still hold. If someone ever drops or alters a CHECK or index, the
    // service-layer guards would silently become "the only thing" — a
    // single bug away from letting bad state through. These tests keep
    // that promise explicit.

    it('DB rejects a driver with pending_activation (chck_auth_requirements)', async () => {
      await expect(
        db.query(
          `INSERT INTO user_account
             (f_name, l_name, email, role, account_status)
           VALUES ('X', 'Y', $1, 'driver', 'pending_activation')`,
          [`drv-pending-${randomUUID()}@example.com`],
        ),
      ).rejects.toThrow(/violates check constraint|chck_auth_requirements/i);
    });

    it('DB rejects a driver with a command_center_id (branch_scope_check)', async () => {
      const commandCenterId = await seedCommandCenter();

      await expect(
        db.query(
          `INSERT INTO user_account
             (f_name, l_name, email, role, command_center_id)
           VALUES ('X', 'Y', $1, 'driver', $2)`,
          [`drv-cc-${randomUUID()}@example.com`, commandCenterId],
        ),
      ).rejects.toThrow(/violates check constraint|branch_scope_check/i);
    });

    it('DB rejects an admin without a command_center_id (branch_scope_check)', async () => {
      await expect(
        db.query(
          `INSERT INTO user_account
             (f_name, l_name, email, role)
           VALUES ('X', 'Y', $1, 'admin')`,
          [`adm-nocc-${randomUUID()}@example.com`],
        ),
      ).rejects.toThrow(/violates check constraint|branch_scope_check/i);
    });

    it('DB enforces case-insensitive email uniqueness over live rows', async () => {
      // Migration 003: uq_user_account_email_lower (lower(email) WHERE
      // deleted_at IS NULL). Two live accounts sharing lower(email) is
      // impossible — proving the partial index still exists.
      const sharedEmail = `live-dup-${randomUUID()}@example.com`;
      await seedUser({ email: sharedEmail.toLowerCase() });

      await expect(
        seedUser({ email: sharedEmail.toUpperCase() }),
      ).rejects.toThrow(
        /violates unique constraint|uq_user_account_email_lower|duplicate key/i,
      );
    });
  });
});
