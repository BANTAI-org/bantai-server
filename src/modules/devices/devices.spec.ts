/**
 * Devices Module Test Suite
 *
 * Covers:
 * - DevicesService: register, pair, unpair, report lost, decommission, heartbeat
 * - DevicesController: role-based access, security logic (driver pairing to self, driver viewing own devices)
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { Role } from '../../common/enums/role-enum';
import { DeviceStatus } from './enums/device-status.enum';
import { DevicesService } from './devices.service';
import { DevicesController } from './devices.controller';
import { DeviceEntity } from './interfaces/device-entity.interface';
import { DriverDeviceView } from './interfaces/driver-device-view.interface';
import { CreateDeviceDto } from './dto/devices.dto';
import { PairDeviceDto } from './dto/devices.dto';

/* =====================================================================
 * TYPES
 * ===================================================================== */

type ServiceDeps = ConstructorParameters<typeof DevicesService>;
type ControllerDeps = ConstructorParameters<typeof DevicesController>;

type AsyncFn = (...args: any[]) => Promise<any>;
type AsyncMock = jest.Mock<AsyncFn>;

interface MockRepo {
  registerNewDevice: AsyncMock;
  getDeviceIdByHardwareSerial: AsyncMock;
  getConnectedDeviceForDriver: AsyncMock;
  pairDevice: AsyncMock;
  getDeviceById: AsyncMock;
  getDevicesByStatus: AsyncMock;
  getDevicesByDriver: AsyncMock;
  updateDevice: AsyncMock;
  addDevicePairingHistory: AsyncMock;
  getDevicePairingHistory: AsyncMock;
}

interface MockService {
  registerDevice: AsyncMock;
  pairDevice: AsyncMock;
  unpairDevice: AsyncMock;
  reportLost: AsyncMock;
  decommissionDevice: AsyncMock;
  getDeviceById: AsyncMock;
  getConnectedDeviceForDriver: AsyncMock;
  getDevicesByStatus: AsyncMock;
  getDevicesByDriver: AsyncMock;
  updateHeartbeat: AsyncMock;
  getDevicePairingHistory: AsyncMock;
}

/* =====================================================================
 * MOCK FACTORIES
 * ===================================================================== */

const createMockRepo = (): MockRepo => ({
  registerNewDevice: jest.fn<AsyncFn>(),
  getDeviceIdByHardwareSerial: jest.fn<AsyncFn>(),
  getConnectedDeviceForDriver: jest.fn<AsyncFn>(),
  pairDevice: jest.fn<AsyncFn>(),
  getDeviceById: jest.fn<AsyncFn>(),
  getDevicesByStatus: jest.fn<AsyncFn>(),
  getDevicesByDriver: jest.fn<AsyncFn>(),
  updateDevice: jest.fn<AsyncFn>(),
  addDevicePairingHistory: jest.fn<AsyncFn>(),
  getDevicePairingHistory: jest.fn<AsyncFn>(),
});

const createMockService = (): MockService => ({
  registerDevice: jest.fn<AsyncFn>(),
  pairDevice: jest.fn<AsyncFn>(),
  unpairDevice: jest.fn<AsyncFn>(),
  reportLost: jest.fn<AsyncFn>(),
  decommissionDevice: jest.fn<AsyncFn>(),
  getDeviceById: jest.fn<AsyncFn>(),
  getConnectedDeviceForDriver: jest.fn<AsyncFn>(),
  getDevicesByStatus: jest.fn<AsyncFn>(),
  getDevicesByDriver: jest.fn<AsyncFn>(),
  updateHeartbeat: jest.fn<AsyncFn>(),
  getDevicePairingHistory: jest.fn<AsyncFn>(),
});

/* =====================================================================
 * TEST CONSTANTS & FIXTURES
 * ===================================================================== */

const TEST_DEVICE_ID = '11111111-1111-1111-1111-111111111111';
const TEST_DRIVER_ID = '22222222-2222-2222-2222-222222222222';
const TEST_ADMIN_ID = '33333333-3333-3333-3333-333333333333';
const TEST_SERIAL = 'BANTAI-CAM-000001';

const mockDevice: DeviceEntity = {
  id: TEST_DEVICE_ID,
  hardwareSerial: TEST_SERIAL,
  status: DeviceStatus.PAIRED,
  driverId: TEST_DRIVER_ID,
  registeredBy: TEST_ADMIN_ID,
  registeredAt: '2026-11-24T10:00:00.000Z',
  pairedAt: '2026-11-24T10:05:00.000Z',
  unpairedAt: null,
  lastHeartbeatAt: '2026-11-24T10:10:00.000Z',
};

const mockDeviceView: DriverDeviceView = {
  deviceId: TEST_DEVICE_ID,
  hardwareSerial: TEST_SERIAL,
  deviceStatus: DeviceStatus.PAIRED,
  pairedAt: '2026-11-24T10:05:00.000Z',
};

/* =====================================================================
 * DEVICES SERVICE TESTS
 * ===================================================================== */

describe('DevicesService', () => {
  let service: DevicesService;
  let mockRepo: MockRepo;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRepo = createMockRepo();
    service = new DevicesService(mockRepo as unknown as ServiceDeps[0]);
  });

  describe('registerDevice', () => {
    test('should delegate to repository', async () => {
      mockRepo.registerNewDevice.mockResolvedValue(mockDevice);

      const result = await service.registerDevice({
        hardwareSerial: TEST_SERIAL,
        registeredBy: TEST_ADMIN_ID,
      });

      expect(mockRepo.registerNewDevice).toHaveBeenCalledWith({
        hardwareSerial: TEST_SERIAL,
        registeredBy: TEST_ADMIN_ID,
      });
      expect(result).toEqual(mockDevice);
    });
  });

  describe('pairDevice', () => {
    test('should delegate to repository', async () => {
      mockRepo.pairDevice.mockResolvedValue(mockDevice);

      const result = await service.pairDevice({
        deviceId: TEST_DEVICE_ID,
        driverId: TEST_DRIVER_ID,
        pairedBy: TEST_ADMIN_ID,
      });

      expect(mockRepo.pairDevice).toHaveBeenCalledWith({
        deviceId: TEST_DEVICE_ID,
        driverId: TEST_DRIVER_ID,
        pairedBy: TEST_ADMIN_ID,
      });
      expect(result).toEqual(mockDevice);
    });
  });

  describe('unpairDevice', () => {
    test('should throw NotFoundException if device does not exist', async () => {
      mockRepo.getDeviceById.mockResolvedValue(null);

      await expect(
        service.unpairDevice(TEST_DEVICE_ID, TEST_ADMIN_ID),
      ).rejects.toThrow(`Device with ID ${TEST_DEVICE_ID} not found`);
    });

    test('should throw BadRequestException if device is not paired', async () => {
      mockRepo.getDeviceById.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.INVENTORY,
      });

      await expect(
        service.unpairDevice(TEST_DEVICE_ID, TEST_ADMIN_ID),
      ).rejects.toThrow(
        `Device is not currently paired (current status: inventory)`,
      );
    });

    test('should update device to inventory and add history', async () => {
      mockRepo.getDeviceById.mockResolvedValue(mockDevice);
      mockRepo.updateDevice.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.INVENTORY,
        driverId: null,
      });

      const result = await service.unpairDevice(TEST_DEVICE_ID, TEST_ADMIN_ID);

      expect(mockRepo.updateDevice).toHaveBeenCalledWith(TEST_DEVICE_ID, {
        status: DeviceStatus.INVENTORY,
        driverId: null,
        pairedAt: null,
        unpairedAt: expect.any(String),
      });
      expect(mockRepo.addDevicePairingHistory).toHaveBeenCalledWith(
        TEST_DEVICE_ID,
        TEST_DRIVER_ID,
        TEST_ADMIN_ID,
        expect.any(Date),
        expect.any(Date),
        'manual_unpair',
      );
      expect(result.status).toBe(DeviceStatus.INVENTORY);
    });
  });

  describe('reportLost', () => {
    test('should throw NotFoundException if device does not exist', async () => {
      mockRepo.getDeviceById.mockResolvedValue(null);

      await expect(
        service.reportLost(TEST_DEVICE_ID, TEST_ADMIN_ID),
      ).rejects.toThrow(`Device with ID ${TEST_DEVICE_ID} not found`);
    });

    test('should throw BadRequestException if already reported lost or decommissioned', async () => {
      mockRepo.getDeviceById.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.REPORTED_LOST,
      });

      await expect(
        service.reportLost(TEST_DEVICE_ID, TEST_ADMIN_ID),
      ).rejects.toThrow(
        `Device cannot be reported lost (current status: reported_lost)`,
      );
    });

    test('should update device to reported_lost', async () => {
      mockRepo.getDeviceById.mockResolvedValue(mockDevice);
      mockRepo.updateDevice.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.REPORTED_LOST,
      });

      const result = await service.reportLost(TEST_DEVICE_ID, TEST_ADMIN_ID);

      expect(mockRepo.updateDevice).toHaveBeenCalledWith(TEST_DEVICE_ID, {
        status: DeviceStatus.REPORTED_LOST,
      });
      expect(result.status).toBe(DeviceStatus.REPORTED_LOST);
    });
  });

  describe('decommissionDevice', () => {
    test('should throw NotFoundException if device does not exist', async () => {
      mockRepo.getDeviceById.mockResolvedValue(null);

      await expect(service.decommissionDevice(TEST_DEVICE_ID)).rejects.toThrow(
        `Device with ID ${TEST_DEVICE_ID} not found`,
      );
    });

    test('should throw BadRequestException if already decommissioned', async () => {
      mockRepo.getDeviceById.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.DECOMMISSIONED,
      });

      await expect(service.decommissionDevice(TEST_DEVICE_ID)).rejects.toThrow(
        'Device is already decommissioned',
      );
    });

    test('should update device and add history if it had a driver', async () => {
      mockRepo.getDeviceById.mockResolvedValue(mockDevice);
      mockRepo.updateDevice.mockResolvedValue({
        ...mockDevice,
        status: DeviceStatus.DECOMMISSIONED,
      });

      const result = await service.decommissionDevice(TEST_DEVICE_ID);

      expect(mockRepo.updateDevice).toHaveBeenCalledWith(TEST_DEVICE_ID, {
        status: DeviceStatus.DECOMMISSIONED,
        driverId: null,
        pairedAt: null,
        unpairedAt: expect.any(String),
      });
      expect(mockRepo.addDevicePairingHistory).toHaveBeenCalledWith(
        TEST_DEVICE_ID,
        TEST_DRIVER_ID,
        null,
        expect.any(Date),
        expect.any(Date),
        'decommissioned',
      );
      expect(result.status).toBe(DeviceStatus.DECOMMISSIONED);
    });
  });

  describe('updateHeartbeat', () => {
    test('should throw NotFoundException if device does not exist', async () => {
      mockRepo.getDeviceById.mockResolvedValue(null);

      await expect(service.updateHeartbeat(TEST_DEVICE_ID)).rejects.toThrow(
        `Device with ID ${TEST_DEVICE_ID} not found`,
      );
    });

    test('should update lastHeartbeatAt', async () => {
      mockRepo.getDeviceById.mockResolvedValue(mockDevice);
      mockRepo.updateDevice.mockResolvedValue({
        ...mockDevice,
        lastHeartbeatAt: '2026-11-24T11:00:00.000Z',
      });

      const result = await service.updateHeartbeat(TEST_DEVICE_ID);

      expect(mockRepo.updateDevice).toHaveBeenCalledWith(TEST_DEVICE_ID, {
        lastHeartbeatAt: expect.any(String),
      });
      expect(result.lastHeartbeatAt).toBe('2026-11-24T11:00:00.000Z');
    });
  });

  // ADDED THIS SECTION TO UTILIZE mockDeviceView
  describe('getConnectedDeviceForDriver', () => {
    test('should return the device view from repository', async () => {
      mockRepo.getConnectedDeviceForDriver.mockResolvedValue(mockDeviceView);

      const result = await service.getConnectedDeviceForDriver(TEST_DRIVER_ID);

      expect(mockRepo.getConnectedDeviceForDriver).toHaveBeenCalledWith(
        TEST_DRIVER_ID,
      );
      expect(result).toEqual(mockDeviceView);
    });
  });
});

/* =====================================================================
 * DEVICES CONTROLLER TESTS
 * ===================================================================== */

describe('DevicesController - Security & Routing', () => {
  let controller: DevicesController;
  let mockService: MockService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockService = createMockService();
    controller = new DevicesController(
      mockService as unknown as ControllerDeps[0],
    );
  });

  describe('registerDevice', () => {
    test('should fallback to JWT userId if registeredBy is missing', async () => {
      const dto: CreateDeviceDto = { hardwareSerial: TEST_SERIAL };
      mockService.registerDevice.mockResolvedValue(mockDevice);

      await controller.registerDevice(dto, TEST_ADMIN_ID);

      expect(mockService.registerDevice).toHaveBeenCalledWith({
        hardwareSerial: TEST_SERIAL,
        registeredBy: TEST_ADMIN_ID, // Should fallback to passed userId
      });
    });
  });

  describe('pairDevice', () => {
    test('DRIVER should only pair to THEMSELVES', async () => {
      const dto: PairDeviceDto = {
        hardwareSerial: TEST_SERIAL,
        driverId: 'SOME_OTHER_UUID', // Malicious attempt
      };
      mockService.pairDevice.mockResolvedValue(mockDevice);

      await controller.pairDevice(dto, TEST_DRIVER_ID, Role.DRIVER);

      expect(mockService.pairDevice).toHaveBeenCalledWith({
        deviceId: undefined,
        hardwareSerial: TEST_SERIAL,
        driverId: TEST_DRIVER_ID, // Should FORCE to JWT userId
        pairedBy: TEST_DRIVER_ID,
      });
    });

    test('ADMIN can pair to a specific driver', async () => {
      const dto: PairDeviceDto = {
        hardwareSerial: TEST_SERIAL,
        driverId: TEST_DRIVER_ID,
      };
      mockService.pairDevice.mockResolvedValue(mockDevice);

      await controller.pairDevice(dto, TEST_ADMIN_ID, Role.ADMIN);

      expect(mockService.pairDevice).toHaveBeenCalledWith({
        deviceId: undefined,
        hardwareSerial: TEST_SERIAL,
        driverId: TEST_DRIVER_ID, // Should use DTO driverId
        pairedBy: TEST_ADMIN_ID, // Should track the Admin who paired it
      });
    });
  });

  describe('getDevicesByDriver', () => {
    test("DRIVER cannot view another driver's devices", async () => {
      await expect(
        controller.getDevicesByDriver(
          'DIFFERENT_UUID',
          TEST_DRIVER_ID,
          Role.DRIVER,
        ),
      ).rejects.toThrow('You can only view your own devices');

      expect(mockService.getDevicesByDriver).not.toHaveBeenCalled();
    });

    test('DRIVER can view their own devices', async () => {
      mockService.getDevicesByDriver.mockResolvedValue([mockDevice]);

      await controller.getDevicesByDriver(
        TEST_DRIVER_ID,
        TEST_DRIVER_ID,
        Role.DRIVER,
      );

      expect(mockService.getDevicesByDriver).toHaveBeenCalledWith(
        TEST_DRIVER_ID,
      );
    });

    test("ADMIN can view any driver's devices", async () => {
      mockService.getDevicesByDriver.mockResolvedValue([mockDevice]);

      await controller.getDevicesByDriver(
        TEST_DRIVER_ID,
        TEST_ADMIN_ID,
        Role.ADMIN,
      );

      expect(mockService.getDevicesByDriver).toHaveBeenCalledWith(
        TEST_DRIVER_ID,
      );
    });
  });

  describe('getDevice', () => {
    test('should throw NotFoundException if device does not exist', async () => {
      mockService.getDeviceById.mockResolvedValue(null);

      await expect(controller.getDevice(TEST_DEVICE_ID)).rejects.toThrow(
        'Device not found',
      );
    });

    test('should return device if exists', async () => {
      mockService.getDeviceById.mockResolvedValue(mockDevice);

      const result = await controller.getDevice(TEST_DEVICE_ID);

      expect(result).toEqual(mockDevice);
    });
  });
});
