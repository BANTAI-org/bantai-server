import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { randomUUID } from 'crypto';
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

  // A role that is neither SUPER nor DRIVER (admin/responder need a command center)
  const NON_SUPER_ROLE = Object.values(Role).find(
    (r) => r !== Role.SUPER && r !== Role.DRIVER,
  );

  /**
   * Inserts a throwaway command center and tracks it for cleanup.
   * The cc_type value is read from the enum itself, so no guessing.
   */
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

  /**
   * Inserts a throwaway user and tracks it for cleanup.
   *
   * chck_auth_requirements:
   *  - admin/responder/super: pending_activation => no password,
   *    active => password required, deactivated => anything
   *  - driver: active or deactivated only (password optional)
   *
   * branch_scope_check:
   *  - admin/responder => command_center_id required
   *  - driver/super    => command_center_id must be NULL
   */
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
        ? await bcrypt.hash(PASSWORD, 4) // low cost = fast tests
        : overrides.passwordHash;

    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, password_hash, role, account_status, deleted_at, command_center_id)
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

    // Safety: these tests insert and delete data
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
    // moduleRef is undefined if beforeAll failed to compile AppModule.
    // DatabaseService should end its pool in onModuleDestroy.
    await moduleRef?.close();
  });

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
      {
        secret: configService.getOrThrow<string>('JWT_SECRET'),
      },
    );
    expect(accessPayload.sub).toBe(user.id);
    expect(accessPayload.role).toBe(Role.SUPER);
    expect(accessPayload.command_center_id).toBeUndefined();

    // One session row, storing the HASH (never the raw token)
    const sessions = await getSessions(user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].refresh_token_hash).toBe(sha256(tokens.refreshToken));
    expect(sessions[0].refresh_token_hash).not.toBe(tokens.refreshToken);
    expect(sessions[0].is_revoked).toBe(false);
    expect(new Date(sessions[0].expires_at).getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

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

  it('rejects a soft-deleted account without creating a session', async () => {
    const user = await seedUser({ deletedAt: new Date() });

    await expect(
      authService.manualLogin({ email: user.email, password: PASSWORD }),
    ).rejects.toThrow(UnauthorizedException);

    expect(await getSessions(user.id)).toHaveLength(0);
  });

  it('rejects an active driver with no local password', async () => {
    // chck_auth_requirements only allows an active account without a
    // password_hash when the role is 'driver'.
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

  it('matches email case-insensitively? (documents current behavior)', async () => {
    // The DB index is on lower(email), but findUserByEmail uses `email = $1`.
    // This test records what actually happens so a change is noticed.
    const user = await seedUser({ email: `it-${randomUUID()}@example.com` });

    await expect(
      authService.manualLogin({
        email: user.email.toUpperCase(),
        password: PASSWORD,
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('keeps multiple sessions for SUPER users on repeated logins', async () => {
    const user = await seedUser({ role: Role.SUPER });
    const creds = { email: user.email, password: PASSWORD };

    await authService.manualLogin(creds);
    await authService.manualLogin(creds);

    expect(await getSessions(user.id)).toHaveLength(2);
  });

  it('keeps only one session for non-SUPER users on repeated logins', async () => {
    const commandCenterId = await seedCommandCenter();
    const user = await seedUser({ role: NON_SUPER_ROLE, commandCenterId });
    const creds = { email: user.email, password: PASSWORD };

    const first = await authService.manualLogin(creds);
    const second = await authService.manualLogin(creds);

    const sessions = await getSessions(user.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].refresh_token_hash).toBe(sha256(second.refreshToken));
    expect(sessions[0].refresh_token_hash).not.toBe(sha256(first.refreshToken));
  });

  it('includes command_center_id in the access token for non-SUPER users', async () => {
    const commandCenterId = await seedCommandCenter();
    const user = await seedUser({ role: NON_SUPER_ROLE, commandCenterId });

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
