/**
 * Profile Change Request Module Unit Tests
 *
 * Covers:
 * - ProfileChangeRequestService: submit rules, ownership checks, admin scoping,
 *   approve/reject/cancel flows and race handling
 * - ProfileChangeRequestRepository: query parameters, pagination cursor,
 *   limit clamping, unique-violation mapping
 * - ProfileChangeRequestController: delegation with the JWT user
 */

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
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { Role } from '../../common/enums/role-enum';
import { ProfileChangeRequestService } from './profile-change-request.service';
import { ProfileChangeRequestRepository } from './profile-change-request.repository';
import { ProfileChangeRequestController } from './profile-change-request.controller';
import type { AuthenticatedUser } from '../../common/interfaces/authenticated-user.interface';
import type { SubmitProfileChangeRequestDto } from './dto/submit-profile-change-request.dto';
import type { ApproveProfileChangeRequestDto } from './dto/approve-profile-change-request.dto';
import type { RejectProfileChangeRequestDto } from './dto/reject-profile-change-request.dto';
import type { ListProfileChangeRequestsQueryDto } from './dto/list-profile-change-requests-query.dto';
import type { ListAdminProfileChangeRequestsQueryDto } from './dto/list-admin-profile-change-requests-query.dto';

/* =====================================================================
 * SHARED TYPES & HELPERS
 * ===================================================================== */

type AsyncFn = (...args: any[]) => Promise<any>;
type AsyncMock = jest.Mock<AsyncFn>;

const dtoOf = <T>(value: unknown): T => value as T;

const userOf = (
  role: Role,
  commandCenterId: string | null = null,
  sub = RESPONDER_ID,
): AuthenticatedUser =>
  ({
    sub,
    role,
    command_center_id: commandCenterId,
  }) as unknown as AuthenticatedUser;

const REQUEST_ID = '11111111-1111-1111-1111-111111111111';
const RESPONDER_ID = '22222222-2222-2222-2222-222222222222';
const ADMIN_ID = '33333333-3333-3333-3333-333333333333';
const CC_ID = '44444444-4444-4444-4444-444444444444';
const OTHER_CC_ID = '55555555-5555-5555-5555-555555555555';

const pendingRequest = (overrides: Record<string, unknown> = {}) => ({
  id: REQUEST_ID,
  responderId: RESPONDER_ID,
  commandCenterId: CC_ID,
  status: 'pending',
  ...overrides,
});

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

/* =====================================================================
 * SERVICE
 * ===================================================================== */

describe('ProfileChangeRequestService', () => {
  let repo: {
    getResponderCommandCenter: AsyncMock;
    getCommandCenterIdOnId: AsyncMock;
    createRequest: AsyncMock;
    findById: AsyncMock;
    findPendingByResponder: AsyncMock;
    list: AsyncMock;
    updateStatus: AsyncMock;
  };
  let service: ProfileChangeRequestService;

  beforeEach(() => {
    repo = {
      getResponderCommandCenter: jest.fn<AsyncFn>().mockResolvedValue(CC_ID),
      getCommandCenterIdOnId: jest.fn<AsyncFn>(),
      createRequest: jest.fn<AsyncFn>(),
      findById: jest.fn<AsyncFn>(),
      findPendingByResponder: jest.fn<AsyncFn>(),
      list: jest.fn<AsyncFn>(),
      updateStatus: jest.fn<AsyncFn>(),
    };
    service = new ProfileChangeRequestService(
      repo as unknown as ProfileChangeRequestRepository,
    );
  });

  /* ------------------------------ submit ------------------------------ */
  describe('submit', () => {
    const responder = userOf(Role.RESPONDER);
    const submit = (dto: Record<string, unknown>) =>
      service.submit(responder, dtoOf<SubmitProfileChangeRequestDto>(dto));

    test('rejects a missing or empty changes object', async () => {
      await expect(submit({})).rejects.toThrow(
        'changes must include at least one field',
      );
      await expect(submit({ changes: {} })).rejects.toThrow(
        BadRequestException,
      );
      expect(repo.createRequest).not.toHaveBeenCalled();
    });

    test.each(['f_name', 'l_name', 'm_name'])(
      'requires a reason when changing %s',
      async (field) => {
        await expect(submit({ changes: { [field]: 'New' } })).rejects.toThrow(
          'reason is required when changing any part of your name.',
        );
        expect(repo.getResponderCommandCenter).not.toHaveBeenCalled();
      },
    );

    test('treats a whitespace-only reason as missing', async () => {
      await expect(
        submit({ changes: { f_name: 'New' }, reason: '   ' }),
      ).rejects.toThrow(BadRequestException);
    });

    test('does not require a reason for non-name changes', async () => {
      repo.createRequest.mockResolvedValue({ id: REQUEST_ID });

      await submit({ changes: { m_number: '+639171234567' } });

      expect(repo.createRequest).toHaveBeenCalledWith({
        responderId: RESPONDER_ID,
        commandCenterId: CC_ID,
        changes: { m_number: '+639171234567' },
        reason: null,
      });
    });

    test('forbids inactive or unassigned responders', async () => {
      repo.getResponderCommandCenter.mockResolvedValue(null);

      await expect(
        submit({ changes: { m_number: '+639171234567' } }),
      ).rejects.toThrow(ForbiddenException);
      expect(repo.createRequest).not.toHaveBeenCalled();
    });

    test('creates the request in the responder’s own command center', async () => {
      repo.createRequest.mockResolvedValue({ id: REQUEST_ID });

      const result = await submit({
        changes: { f_name: 'Juana' },
        reason: 'Legal name change',
      });

      expect(repo.getResponderCommandCenter).toHaveBeenCalledWith(RESPONDER_ID);
      expect(repo.createRequest).toHaveBeenCalledWith({
        responderId: RESPONDER_ID,
        commandCenterId: CC_ID,
        changes: { f_name: 'Juana' },
        reason: 'Legal name change',
      });
      expect(result).toEqual({ id: REQUEST_ID });
    });
  });

  /* ------------------------- responder reads -------------------------- */
  describe('responder reads', () => {
    const responder = userOf(Role.RESPONDER);

    test('getMyPendingRequest looks up by the JWT subject', async () => {
      repo.findPendingByResponder.mockResolvedValue(null);

      expect(await service.getMyPendingRequest(responder)).toBeNull();
      expect(repo.findPendingByResponder).toHaveBeenCalledWith(RESPONDER_ID);
    });

    test('listMine scopes the list to the caller', async () => {
      repo.list.mockResolvedValue({ data: [], nextCursor: null });
      const query = dtoOf<ListProfileChangeRequestsQueryDto>({
        status: 'approved',
        limit: 5,
        cursor: 'abc',
      });

      await service.listMine(responder, query);

      expect(repo.list).toHaveBeenCalledWith({
        responderId: RESPONDER_ID,
        status: 'approved',
        limit: 5,
        cursor: 'abc',
      });
    });

    test('getMine returns the caller’s own request', async () => {
      repo.findById.mockResolvedValue(pendingRequest());

      expect(await service.getMine(responder, REQUEST_ID)).toMatchObject({
        id: REQUEST_ID,
      });
    });

    test('getMine hides unknown and foreign requests as 404', async () => {
      repo.findById.mockResolvedValueOnce(null);
      await expect(service.getMine(responder, REQUEST_ID)).rejects.toThrow(
        NotFoundException,
      );

      repo.findById.mockResolvedValueOnce(
        pendingRequest({ responderId: 'someone-else' }),
      );
      await expect(service.getMine(responder, REQUEST_ID)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  /* ------------------------------ cancel ------------------------------ */
  describe('cancel', () => {
    const responder = userOf(Role.RESPONDER);

    test('404s for unknown and foreign requests', async () => {
      repo.findById.mockResolvedValueOnce(null);
      await expect(service.cancel(responder, REQUEST_ID)).rejects.toThrow(
        NotFoundException,
      );

      repo.findById.mockResolvedValueOnce(
        pendingRequest({ responderId: 'someone-else' }),
      );
      await expect(service.cancel(responder, REQUEST_ID)).rejects.toThrow(
        NotFoundException,
      );
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });

    test('409s when the request is no longer pending', async () => {
      repo.findById.mockResolvedValue(pendingRequest({ status: 'approved' }));

      await expect(service.cancel(responder, REQUEST_ID)).rejects.toThrow(
        'Cannot cancel a request that is already approved.',
      );
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });

    test('409s when an admin reviewed it between the read and the update', async () => {
      repo.findById.mockResolvedValue(pendingRequest());
      repo.updateStatus.mockResolvedValue(null);

      await expect(service.cancel(responder, REQUEST_ID)).rejects.toThrow(
        ConflictException,
      );
    });

    test('cancels with no reviewer and no notes', async () => {
      repo.findById.mockResolvedValue(pendingRequest());
      repo.updateStatus.mockResolvedValue({ status: 'cancelled' });

      const result = await service.cancel(responder, REQUEST_ID);

      expect(repo.updateStatus).toHaveBeenCalledWith({
        id: REQUEST_ID,
        status: 'cancelled',
        reviewedById: null,
        reviewerNotes: null,
      });
      expect(result).toEqual({ status: 'cancelled' });
    });
  });

  /* --------------------------- admin listing -------------------------- */
  describe('listForAdmin', () => {
    const query = (extra: Record<string, unknown> = {}) =>
      dtoOf<ListAdminProfileChangeRequestsQueryDto>({
        status: 'pending',
        limit: 10,
        ...extra,
      });

    beforeEach(() => {
      repo.list.mockResolvedValue({ data: [], nextCursor: null });
    });

    test('admins are scoped to their token command center and ignore the query', async () => {
      await service.listForAdmin(
        userOf(Role.ADMIN, CC_ID, ADMIN_ID),
        query({ commandCenterId: OTHER_CC_ID }),
      );

      expect(repo.list).toHaveBeenCalledWith(
        expect.objectContaining({ commandCenterId: CC_ID, status: 'pending' }),
      );
      expect(repo.getCommandCenterIdOnId).not.toHaveBeenCalled();
    });

    test('an admin without a command center is forbidden', async () => {
      await expect(
        service.listForAdmin(userOf(Role.ADMIN, null, ADMIN_ID), query()),
      ).rejects.toThrow(ForbiddenException);
      expect(repo.list).not.toHaveBeenCalled();
    });

    test('super must supply commandCenterId', async () => {
      await expect(
        service.listForAdmin(userOf(Role.SUPER, null, ADMIN_ID), query()),
      ).rejects.toThrow('commandCenterId is required for super users.');
    });

    test('super gets 404 for an unknown command center', async () => {
      repo.getCommandCenterIdOnId.mockResolvedValue(undefined);

      await expect(
        service.listForAdmin(
          userOf(Role.SUPER, null, ADMIN_ID),
          query({ commandCenterId: OTHER_CC_ID }),
        ),
      ).rejects.toThrow(NotFoundException);
    });

    test('super lists the requested command center', async () => {
      repo.getCommandCenterIdOnId.mockResolvedValue(OTHER_CC_ID);

      await service.listForAdmin(
        userOf(Role.SUPER, null, ADMIN_ID),
        query({ commandCenterId: OTHER_CC_ID }),
      );

      expect(repo.list).toHaveBeenCalledWith(
        expect.objectContaining({ commandCenterId: OTHER_CC_ID }),
      );
    });
  });

  /* ------------------------ getForAdmin / review ----------------------- */
  describe('getForAdmin', () => {
    test('404s when the request does not exist', async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.getForAdmin(userOf(Role.ADMIN, CC_ID, ADMIN_ID), REQUEST_ID),
      ).rejects.toThrow(NotFoundException);
    });

    test('forbids an admin from another command center', async () => {
      repo.findById.mockResolvedValue(pendingRequest());

      await expect(
        service.getForAdmin(
          userOf(Role.ADMIN, OTHER_CC_ID, ADMIN_ID),
          REQUEST_ID,
        ),
      ).rejects.toThrow(/own command center/);
    });

    test('allows the owning admin and any super', async () => {
      repo.findById.mockResolvedValue(pendingRequest());

      await expect(
        service.getForAdmin(userOf(Role.ADMIN, CC_ID, ADMIN_ID), REQUEST_ID),
      ).resolves.toMatchObject({ id: REQUEST_ID });
      await expect(
        service.getForAdmin(userOf(Role.SUPER, null, ADMIN_ID), REQUEST_ID),
      ).resolves.toMatchObject({ id: REQUEST_ID });
    });

    test('forbids roles that are neither admin nor super', async () => {
      repo.findById.mockResolvedValue(pendingRequest());

      await expect(
        service.getForAdmin(userOf(Role.RESPONDER, CC_ID), REQUEST_ID),
      ).rejects.toThrow(/Only admins and super users/);
    });

    test('forbids an admin whose token has no command center', async () => {
      repo.findById.mockResolvedValue(pendingRequest());

      await expect(
        service.getForAdmin(userOf(Role.ADMIN, null, ADMIN_ID), REQUEST_ID),
      ).rejects.toThrow('No command center assigned to this user.');
    });
  });

  describe.each([
    {
      name: 'approve',
      status: 'approved',
      call: (user: AuthenticatedUser, notes?: string) =>
        service.approve(
          user,
          REQUEST_ID,
          dtoOf<ApproveProfileChangeRequestDto>({ notes }),
        ),
    },
    {
      name: 'reject',
      status: 'rejected',
      call: (user: AuthenticatedUser, notes?: string) =>
        service.reject(
          user,
          REQUEST_ID,
          dtoOf<RejectProfileChangeRequestDto>({ notes }),
        ),
    },
  ])('$name', ({ status, call }) => {
    const admin = userOf(Role.ADMIN, CC_ID, ADMIN_ID);

    test('404s when the request does not exist', async () => {
      repo.findById.mockResolvedValue(null);

      await expect(call(admin, 'notes')).rejects.toThrow(NotFoundException);
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });

    test('forbids an admin from another command center', async () => {
      repo.findById.mockResolvedValue(
        pendingRequest({ commandCenterId: OTHER_CC_ID }),
      );

      await expect(call(admin, 'notes')).rejects.toThrow(ForbiddenException);
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });

    test('409s when the request was already reviewed', async () => {
      repo.findById.mockResolvedValue(pendingRequest({ status: 'cancelled' }));

      await expect(call(admin, 'notes')).rejects.toThrow(
        /already cancelled and cannot be/,
      );
      expect(repo.updateStatus).not.toHaveBeenCalled();
    });

    test('409s when another reviewer wins the race', async () => {
      repo.findById.mockResolvedValue(pendingRequest());
      repo.updateStatus.mockResolvedValue(null);

      await expect(call(admin, 'notes')).rejects.toThrow(
        'Another reviewer acted on this request first.',
      );
    });

    test(`sets status ${status} with the reviewer and notes`, async () => {
      repo.findById.mockResolvedValue(pendingRequest());
      repo.updateStatus.mockResolvedValue({ id: REQUEST_ID, status });

      const result = await call(admin, 'looks fine');

      expect(repo.updateStatus).toHaveBeenCalledWith({
        id: REQUEST_ID,
        status,
        reviewedById: ADMIN_ID,
        reviewerNotes: 'looks fine',
      });
      expect(result).toEqual({ id: REQUEST_ID, status });
    });

    test('super can review any command center', async () => {
      repo.findById.mockResolvedValue(
        pendingRequest({ commandCenterId: OTHER_CC_ID }),
      );
      repo.updateStatus.mockResolvedValue({ id: REQUEST_ID, status });

      await expect(
        call(userOf(Role.SUPER, null, ADMIN_ID), 'ok'),
      ).resolves.toBeDefined();
    });
  });

  test('approve stores null notes when none are given', async () => {
    repo.findById.mockResolvedValue(pendingRequest());
    repo.updateStatus.mockResolvedValue({ status: 'approved' });

    await service.approve(
      userOf(Role.ADMIN, CC_ID, ADMIN_ID),
      REQUEST_ID,
      dtoOf<ApproveProfileChangeRequestDto>({}),
    );

    expect(repo.updateStatus).toHaveBeenCalledWith(
      expect.objectContaining({ reviewerNotes: null }),
    );
  });
});

/* =====================================================================
 * REPOSITORY
 * ===================================================================== */

describe('ProfileChangeRequestRepository', () => {
  let db: { query: AsyncMock };
  let repository: ProfileChangeRequestRepository;

  const sqlOf = (n = 0): string =>
    (db.query.mock.calls as unknown as [string, unknown[]][])[n][0];
  const valuesOf = (n = 0): unknown[] =>
    (db.query.mock.calls as unknown as [string, unknown[]][])[n][1];

  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64');

  beforeEach(() => {
    db = { query: jest.fn<AsyncFn>().mockResolvedValue({ rows: [] }) };
    repository = new ProfileChangeRequestRepository(
      db as unknown as ConstructorParameters<
        typeof ProfileChangeRequestRepository
      >[0],
    );
  });

  describe('getResponderCommandCenter', () => {
    test('returns the command center, or null when not eligible', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ command_center_id: CC_ID }] });
      expect(await repository.getResponderCommandCenter(RESPONDER_ID)).toBe(
        CC_ID,
      );

      db.query.mockResolvedValueOnce({ rows: [] });
      expect(
        await repository.getResponderCommandCenter(RESPONDER_ID),
      ).toBeNull();
    });

    test('only matches active, non-deleted responders', async () => {
      await repository.getResponderCommandCenter(RESPONDER_ID);

      expect(sqlOf()).toContain("role = 'responder'");
      expect(sqlOf()).toContain("account_status = 'active'");
      expect(sqlOf()).toContain('deleted_at IS NULL');
      expect(valuesOf()).toEqual([RESPONDER_ID]);
    });
  });

  describe('getCommandCenterIdOnId', () => {
    test('returns the id, or undefined when missing', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: CC_ID }] });
      expect(await repository.getCommandCenterIdOnId(CC_ID)).toBe(CC_ID);

      db.query.mockResolvedValueOnce({ rows: [] });
      expect(await repository.getCommandCenterIdOnId(CC_ID)).toBeUndefined();
    });
  });

  describe('createRequest', () => {
    const input = {
      responderId: RESPONDER_ID,
      commandCenterId: CC_ID,
      changes: { f_name: 'Juana' },
      reason: 'Legal',
    } as unknown as Parameters<
      ProfileChangeRequestRepository['createRequest']
    >[0];

    test('inserts with JSON-encoded changes and returns the joined row', async () => {
      db.query.mockResolvedValue({ rows: [{ id: REQUEST_ID }] });

      const result = await repository.createRequest(input);

      expect(sqlOf()).toContain('INSERT INTO responder_profile_change_request');
      expect(sqlOf()).toContain('$3::jsonb');
      expect(valuesOf()).toEqual([
        RESPONDER_ID,
        CC_ID,
        JSON.stringify({ f_name: 'Juana' }),
        'Legal',
      ]);
      expect(result).toEqual({ id: REQUEST_ID });
    });

    test('maps a unique violation to a 400 about the existing pending request', async () => {
      db.query.mockRejectedValue({ code: '23505' });

      await expect(repository.createRequest(input)).rejects.toThrow(
        new BadRequestException(
          'You already have a pending profile change request.',
        ),
      );
    });

    test('rethrows other database errors unchanged', async () => {
      const boom = new Error('connection lost');
      db.query.mockRejectedValue(boom);

      await expect(repository.createRequest(input)).rejects.toBe(boom);
    });
  });

  describe('find helpers', () => {
    test('findById returns the row or null', async () => {
      db.query.mockResolvedValueOnce({ rows: [{ id: REQUEST_ID }] });
      expect(await repository.findById(REQUEST_ID)).toEqual({ id: REQUEST_ID });

      db.query.mockResolvedValueOnce({ rows: [] });
      expect(await repository.findById(REQUEST_ID)).toBeNull();
    });

    test('findPendingByResponder filters on pending status', async () => {
      await repository.findPendingByResponder(RESPONDER_ID);

      expect(sqlOf()).toContain("r.status = 'pending'");
      expect(valuesOf()).toEqual([RESPONDER_ID]);
    });
  });

  describe('list', () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `id-${i}`,
        submittedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n - i)),
      }));

    test('requires a responderId or commandCenterId', async () => {
      await expect(repository.list({})).rejects.toThrow(
        'Repository.list requires responderId or commandCenterId',
      );
      expect(db.query).not.toHaveBeenCalled();
    });

    test('filters by responder', async () => {
      await repository.list({ responderId: RESPONDER_ID });

      expect(sqlOf()).toContain('r.responder_id = $1');
      expect(valuesOf()).toEqual([RESPONDER_ID, 20]);
    });

    test('filters by command center and status', async () => {
      await repository.list({ commandCenterId: CC_ID, status: 'pending' });

      expect(sqlOf()).toContain('r.command_center_id = $1');
      expect(sqlOf()).toContain('r.status = $2::profile_change_status');
      expect(valuesOf()).toEqual([CC_ID, 'pending', 20]);
    });

    test('prefers responderId when both are given', async () => {
      await repository.list({
        responderId: RESPONDER_ID,
        commandCenterId: CC_ID,
      });

      expect(valuesOf()).toEqual([RESPONDER_ID, 20]);
    });

    test.each([
      [undefined, 20],
      [0, 1],
      [-5, 1],
      [50, 50],
      [500, 100],
    ])('clamps limit %s to %s', async (requested, expected) => {
      await repository.list({ responderId: RESPONDER_ID, limit: requested });

      const values = valuesOf();
      expect(values[values.length - 1]).toBe(expected);
    });

    test('applies a keyset cursor on (submitted_at, id)', async () => {
      const cursor = encode({
        submittedAt: '2026-01-01T00:00:00.000Z',
        id: REQUEST_ID,
      });

      await repository.list({ responderId: RESPONDER_ID, cursor });

      expect(sqlOf()).toContain(
        '(r.submitted_at, r.id) < ($2::timestamptz, $3::uuid)',
      );
      expect(valuesOf()).toEqual([
        RESPONDER_ID,
        '2026-01-01T00:00:00.000Z',
        REQUEST_ID,
        20,
      ]);
    });

    test.each([
      ['not base64 json', '%%%'],
      ['missing id', encode({ submittedAt: '2026-01-01T00:00:00.000Z' })],
      ['missing submittedAt', encode({ id: REQUEST_ID })],
    ])('rejects a malformed cursor (%s)', async (_label, cursor) => {
      await expect(
        repository.list({ responderId: RESPONDER_ID, cursor }),
      ).rejects.toThrow('Malformed cursor token');
      expect(db.query).not.toHaveBeenCalled();
    });

    test('returns a next cursor only when the page is full', async () => {
      db.query.mockResolvedValueOnce({ rows: rows(2) });
      const full = await repository.list({
        responderId: RESPONDER_ID,
        limit: 2,
      });

      const decoded = JSON.parse(
        Buffer.from(full.nextCursor as string, 'base64').toString('utf-8'),
      ) as { submittedAt: string; id: string };
      expect(decoded.id).toBe('id-1');
      expect(decoded.submittedAt).toBe('2026-01-01T00:00:01.000Z');

      db.query.mockResolvedValueOnce({ rows: rows(1) });
      const partial = await repository.list({
        responderId: RESPONDER_ID,
        limit: 2,
      });
      expect(partial.nextCursor).toBeNull();
    });

    test('orders newest first with a stable tiebreaker', async () => {
      await repository.list({ responderId: RESPONDER_ID });

      expect(sqlOf()).toContain('ORDER BY r.submitted_at DESC, r.id DESC');
    });
  });

  describe('updateStatus', () => {
    test('only updates rows that are still pending', async () => {
      db.query.mockResolvedValue({ rows: [{ id: REQUEST_ID }] });

      const result = await repository.updateStatus({
        id: REQUEST_ID,
        status: 'approved',
        reviewedById: ADMIN_ID,
        reviewerNotes: 'ok',
      });

      expect(sqlOf()).toContain("WHERE id = $1 AND status = 'pending'");
      expect(sqlOf()).toContain("CASE WHEN $2 = 'cancelled' THEN NULL");
      expect(valuesOf()).toEqual([REQUEST_ID, 'approved', ADMIN_ID, 'ok']);
      expect(result).toEqual({ id: REQUEST_ID });
    });

    test('returns null when nothing was updated', async () => {
      db.query.mockResolvedValue({ rows: [] });

      expect(
        await repository.updateStatus({
          id: REQUEST_ID,
          status: 'cancelled',
          reviewedById: null,
          reviewerNotes: null,
        }),
      ).toBeNull();
    });
  });
});

/* =====================================================================
 * CONTROLLER
 * ===================================================================== */

describe('ProfileChangeRequestController', () => {
  let service: {
    submit: AsyncMock;
    listMine: AsyncMock;
    getMyPendingRequest: AsyncMock;
    getMine: AsyncMock;
    cancel: AsyncMock;
    listForAdmin: AsyncMock;
    getForAdmin: AsyncMock;
    approve: AsyncMock;
    reject: AsyncMock;
  };
  let controller: ProfileChangeRequestController;

  const responder = userOf(Role.RESPONDER);
  const admin = userOf(Role.ADMIN, CC_ID, ADMIN_ID);

  beforeEach(() => {
    service = {
      submit: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
      listMine: jest.fn<AsyncFn>().mockResolvedValue({ data: [] }),
      getMyPendingRequest: jest.fn<AsyncFn>().mockResolvedValue(null),
      getMine: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
      cancel: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
      listForAdmin: jest.fn<AsyncFn>().mockResolvedValue({ data: [] }),
      getForAdmin: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
      approve: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
      reject: jest.fn<AsyncFn>().mockResolvedValue({ id: REQUEST_ID }),
    };
    controller = new ProfileChangeRequestController(
      service as unknown as ConstructorParameters<
        typeof ProfileChangeRequestController
      >[0],
    );
  });

  test('responder endpoints pass the JWT user through', async () => {
    const dto = dtoOf<SubmitProfileChangeRequestDto>({ changes: {} });
    const query = dtoOf<ListProfileChangeRequestsQueryDto>({});

    await controller.submit(responder, dto);
    await controller.listMine(responder, query);
    await controller.getMyPending(responder);
    await controller.getMine(responder, REQUEST_ID);
    await controller.cancel(responder, REQUEST_ID);

    expect(service.submit).toHaveBeenCalledWith(responder, dto);
    expect(service.listMine).toHaveBeenCalledWith(responder, query);
    expect(service.getMyPendingRequest).toHaveBeenCalledWith(responder);
    expect(service.getMine).toHaveBeenCalledWith(responder, REQUEST_ID);
    expect(service.cancel).toHaveBeenCalledWith(responder, REQUEST_ID);
  });

  test('admin endpoints pass the JWT user through', async () => {
    const query = dtoOf<ListAdminProfileChangeRequestsQueryDto>({});
    const approve = dtoOf<ApproveProfileChangeRequestDto>({ notes: 'ok' });
    const reject = dtoOf<RejectProfileChangeRequestDto>({ notes: 'no' });

    await controller.listAdmin(admin, query);
    await controller.getAdmin(admin, REQUEST_ID);
    await controller.approve(admin, REQUEST_ID, approve);
    await controller.reject(admin, REQUEST_ID, reject);

    expect(service.listForAdmin).toHaveBeenCalledWith(admin, query);
    expect(service.getForAdmin).toHaveBeenCalledWith(admin, REQUEST_ID);
    expect(service.approve).toHaveBeenCalledWith(admin, REQUEST_ID, approve);
    expect(service.reject).toHaveBeenCalledWith(admin, REQUEST_ID, reject);
  });

  test('getMyPending returns null when there is nothing pending', async () => {
    await expect(controller.getMyPending(responder)).resolves.toBeNull();
  });
});
