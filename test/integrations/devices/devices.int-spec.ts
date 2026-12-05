import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { AppModule } from '../../../src/app.module';
import { DatabaseService } from '../../../src/database/database.service';
import { DevicesService } from '../../../src/modules/devices/devices.service';
import { DeviceStatus } from '../../../src/modules/devices/enums/device-status.enum';
import { DeviceEntity } from '../../../src/modules/devices/interfaces/device-entity.interface';
import { DevicePairingHistoryEntity } from '../../../src/modules/devices/interfaces/device-pairing-history-entity.interface';
import { Role } from '../../../src/common/enums/role-enum';

describe('DevicesService (Integration)', () => {
  let moduleRef: TestingModule;
  let devicesService: DevicesService;
  let db: DatabaseService;

  const createdDeviceIds: string[] = [];
  const createdUserIds: string[] = [];

  /**
   * Inserts a throwaway user and tracks it for cleanup.
   * Both roles satisfy chck_auth_requirements and branch_scope_check
   * (no command center for driver/super):
   *  - driver: active, password optional
   *  - super: active, password required
   */
  async function seedUser(role: Role.DRIVER | Role.SUPER): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO user_account
         (f_name, l_name, email, password_hash, role, account_status)
       VALUES ($1, $2, $3, $4, $5, 'active')
       RETURNING id`,
      [
        'Test',
        role === Role.DRIVER ? 'Driver' : 'Super',
        `it-${randomUUID()}@example.com`,
        role === Role.SUPER ? 'integration-test-hash' : null,
        role,
      ],
    );
    createdUserIds.push(rows[0].id);
    return rows[0].id;
  }

  /** Registers an inventory device through the service and tracks it. */
  async function newDevice(registeredBy: string): Promise<DeviceEntity> {
    const device = await devicesService.registerDevice({
      hardwareSerial: `IT-${randomUUID()}`,
      registeredBy,
    });
    createdDeviceIds.push(device.id);
    return device;
  }

  async function historyOf(
    deviceId: string,
  ): Promise<DevicePairingHistoryEntity[]> {
    return (await devicesService.getDevicePairingHistory(
      deviceId,
    )) as DevicePairingHistoryEntity[];
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    devicesService = moduleRef.get(DevicesService, { strict: false });
    db = moduleRef.get(DatabaseService);

    // Safety: these tests insert and delete data
    const dbName = moduleRef
      .get(ConfigService)
      .getOrThrow<string>('DB_DATABASE');
    if (!dbName.endsWith('_test')) {
      throw new Error(`Refusing to run integration tests against "${dbName}"`);
    }
  });

  afterEach(async () => {
    // Devices first. device.driver_id is ON DELETE SET NULL, which would
    // violate chck_device_pairing for a 'paired' device if the driver were
    // deleted first. Deleting devices also cascades to pairing history.
    if (createdDeviceIds.length > 0) {
      await db.query(`DELETE FROM device WHERE id = ANY($1::uuid[])`, [
        createdDeviceIds,
      ]);
      createdDeviceIds.length = 0;
    }

    if (createdUserIds.length > 0) {
      await db.query(`DELETE FROM user_account WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      createdUserIds.length = 0;
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  /* ------------------------------------------------------------------ */
  describe('registerDevice', () => {
    it('creates an unpaired inventory device', async () => {
      const adminId = await seedUser(Role.SUPER);

      const device = await newDevice(adminId);

      expect(device.status).toBe(DeviceStatus.INVENTORY);
      expect(device.registeredBy).toBe(adminId);
      expect(device.driverId).toBeNull();
      expect(device.pairedAt).toBeNull();
      expect(device.lastHeartbeatAt).toBeNull();
    });

    it('rejects a duplicate hardware serial', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);

      await expect(
        devicesService.registerDevice({
          hardwareSerial: device.hardwareSerial,
          registeredBy: adminId,
        }),
      ).rejects.toThrow(/duplicate key/i);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('pairDevice', () => {
    it('pairs by deviceId and records an open history row', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);

      const paired = await devicesService.pairDevice({
        deviceId: device.id,
        driverId,
        pairedBy: adminId,
      });

      expect(paired.status).toBe(DeviceStatus.PAIRED);
      expect(paired.driverId).toBe(driverId);
      expect(paired.pairedAt).not.toBeNull();
      expect(paired.unpairedAt).toBeNull();

      const history = await historyOf(device.id);
      expect(history).toHaveLength(1);
      expect(history[0].driverId).toBe(driverId);
      expect(history[0].pairedBy).toBe(adminId);
      expect(history[0].unpairedAt).toBeNull();
    });

    it('pairs by hardwareSerial', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);

      const paired = await devicesService.pairDevice({
        hardwareSerial: device.hardwareSerial,
        driverId,
      });

      expect(paired.id).toBe(device.id);
      expect(paired.status).toBe(DeviceStatus.PAIRED);
    });

    it('rejects an unknown hardware serial', async () => {
      const driverId = await seedUser(Role.DRIVER);

      await expect(
        devicesService.pairDevice({
          hardwareSerial: `IT-missing-${randomUUID()}`,
          driverId,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects a request with neither deviceId nor hardwareSerial', async () => {
      const driverId = await seedUser(Role.DRIVER);

      await expect(devicesService.pairDevice({ driverId })).rejects.toThrow(
        BadRequestException,
      );
    });

    it("unpairs the driver's previous device when pairing a new one", async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const first = await newDevice(adminId);
      const second = await newDevice(adminId);

      await devicesService.pairDevice({ deviceId: first.id, driverId });
      await devicesService.pairDevice({ deviceId: second.id, driverId });

      const firstAfter = await devicesService.getDeviceById(first.id);
      const secondAfter = await devicesService.getDeviceById(second.id);

      expect(firstAfter?.status).toBe(DeviceStatus.INVENTORY);
      expect(firstAfter?.driverId).toBeNull();
      expect(secondAfter?.status).toBe(DeviceStatus.PAIRED);
      expect(secondAfter?.driverId).toBe(driverId);
    });

    it('rolls back when the target device is not in inventory', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverA = await seedUser(Role.DRIVER);
      const driverB = await seedUser(Role.DRIVER);
      const deviceA = await newDevice(adminId);
      const deviceB = await newDevice(adminId);

      await devicesService.pairDevice({
        deviceId: deviceA.id,
        driverId: driverA,
      });
      await devicesService.pairDevice({
        deviceId: deviceB.id,
        driverId: driverB,
      });

      // Driver A tries to take a device that is already paired to driver B.
      await expect(
        devicesService.pairDevice({ deviceId: deviceB.id, driverId: driverA }),
      ).rejects.toThrow(NotFoundException);

      // The transaction rolled back, so A keeps device A and B keeps device B.
      const a = await devicesService.getDeviceById(deviceA.id);
      const b = await devicesService.getDeviceById(deviceB.id);
      expect(a?.status).toBe(DeviceStatus.PAIRED);
      expect(a?.driverId).toBe(driverA);
      expect(b?.driverId).toBe(driverB);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('unpairDevice', () => {
    it('returns the device to inventory and records the unpair', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);
      await devicesService.pairDevice({ deviceId: device.id, driverId });

      const result = await devicesService.unpairDevice(device.id, adminId);

      expect(result.status).toBe(DeviceStatus.INVENTORY);
      expect(result.driverId).toBeNull();
      expect(result.pairedAt).toBeNull();
      expect(result.unpairedAt).not.toBeNull();

      const history = await historyOf(device.id);
      const closed = history.find((h) => h.unpairReason === 'manual_unpair');
      expect(closed).toBeDefined();
      expect(closed?.driverId).toBe(driverId);
      expect(closed?.unpairedAt).not.toBeNull();
    });

    it('rejects a device that is not paired', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);

      await expect(
        devicesService.unpairDevice(device.id, adminId),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unknown device', async () => {
      await expect(
        devicesService.unpairDevice(randomUUID(), randomUUID()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('reportLost', () => {
    it('marks a paired device as reported_lost and keeps the driver', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);
      await devicesService.pairDevice({ deviceId: device.id, driverId });

      const result = await devicesService.reportLost(device.id, adminId);

      expect(result.status).toBe(DeviceStatus.REPORTED_LOST);
      expect(result.driverId).toBe(driverId);
    });

    it('rejects a device that is already reported lost', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);
      await devicesService.reportLost(device.id, adminId);

      await expect(
        devicesService.reportLost(device.id, adminId),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a decommissioned device', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);
      await devicesService.decommissionDevice(device.id);

      await expect(
        devicesService.reportLost(device.id, adminId),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unknown device', async () => {
      await expect(
        devicesService.reportLost(randomUUID(), randomUUID()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('decommissionDevice', () => {
    it('clears the driver and records history for a paired device', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);
      await devicesService.pairDevice({ deviceId: device.id, driverId });

      const result = await devicesService.decommissionDevice(device.id);

      expect(result.status).toBe(DeviceStatus.DECOMMISSIONED);
      expect(result.driverId).toBeNull();
      expect(result.pairedAt).toBeNull();

      const history = await historyOf(device.id);
      expect(history.some((h) => h.unpairReason === 'decommissioned')).toBe(
        true,
      );
    });

    it('decommissions an inventory device without adding history', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);

      const result = await devicesService.decommissionDevice(device.id);

      expect(result.status).toBe(DeviceStatus.DECOMMISSIONED);
      expect(await historyOf(device.id)).toHaveLength(0);
    });

    it('rejects a device that is already decommissioned', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);
      await devicesService.decommissionDevice(device.id);

      await expect(
        devicesService.decommissionDevice(device.id),
      ).rejects.toThrow(BadRequestException);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('getConnectedDeviceForDriver', () => {
    it('returns null when the driver has never paired a device', async () => {
      const driverId = await seedUser(Role.DRIVER);

      expect(
        await devicesService.getConnectedDeviceForDriver(driverId),
      ).toBeNull();
    });

    it('returns the paired device view', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const device = await newDevice(adminId);
      await devicesService.pairDevice({ deviceId: device.id, driverId });

      const view = await devicesService.getConnectedDeviceForDriver(driverId);

      expect(view).toMatchObject({
        deviceId: device.id,
        hardwareSerial: device.hardwareSerial,
        deviceStatus: DeviceStatus.PAIRED,
      });
      expect(view?.pairedAt).not.toBeNull();
    });

    it('prefers a paired device over a reported_lost one, then falls back', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const lost = await newDevice(adminId);
      const replacement = await newDevice(adminId);

      await devicesService.pairDevice({ deviceId: lost.id, driverId });
      await devicesService.reportLost(lost.id, adminId);
      await devicesService.pairDevice({ deviceId: replacement.id, driverId });

      const preferred =
        await devicesService.getConnectedDeviceForDriver(driverId);
      expect(preferred?.deviceId).toBe(replacement.id);
      expect(preferred?.deviceStatus).toBe(DeviceStatus.PAIRED);

      await devicesService.unpairDevice(replacement.id, adminId);

      const fallback =
        await devicesService.getConnectedDeviceForDriver(driverId);
      expect(fallback?.deviceId).toBe(lost.id);
      expect(fallback?.deviceStatus).toBe(DeviceStatus.REPORTED_LOST);
    });
  });

  /* ------------------------------------------------------------------ */
  describe('queries', () => {
    it('getDevicesByDriver returns only currently paired devices', async () => {
      const adminId = await seedUser(Role.SUPER);
      const driverId = await seedUser(Role.DRIVER);
      const paired = await newDevice(adminId);
      const lost = await newDevice(adminId);

      await devicesService.pairDevice({ deviceId: lost.id, driverId });
      await devicesService.reportLost(lost.id, adminId);
      await devicesService.pairDevice({ deviceId: paired.id, driverId });

      const devices = await devicesService.getDevicesByDriver(driverId);

      expect(devices.map((d) => d.id)).toEqual([paired.id]);
    });

    it('getDevicesByStatus lists devices with that status', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);

      const inventory = await devicesService.getDevicesByStatus(
        DeviceStatus.INVENTORY,
      );
      const decommissioned = await devicesService.getDevicesByStatus(
        DeviceStatus.DECOMMISSIONED,
      );

      expect(inventory.some((d) => d.id === device.id)).toBe(true);
      expect(decommissioned.some((d) => d.id === device.id)).toBe(false);
    });

    it('getDeviceById returns null for an unknown id', async () => {
      expect(await devicesService.getDeviceById(randomUUID())).toBeNull();
    });
  });

  /* ------------------------------------------------------------------ */
  describe('updateHeartbeat', () => {
    it('sets lastHeartbeatAt to roughly now', async () => {
      const adminId = await seedUser(Role.SUPER);
      const device = await newDevice(adminId);

      const updated = await devicesService.updateHeartbeat(device.id);

      expect(updated.lastHeartbeatAt).not.toBeNull();
      const ageMs =
        Date.now() - new Date(updated.lastHeartbeatAt as string).getTime();
      expect(ageMs).toBeLessThan(60_000);
    });

    it('rejects an unknown device', async () => {
      await expect(
        devicesService.updateHeartbeat(randomUUID()),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
