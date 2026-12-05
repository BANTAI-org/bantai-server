import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  UseGuards,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { DevicesService } from './devices.service';
import { CreateDeviceDto } from './dto/devices.dto';
import { PairDeviceDto } from './dto/devices.dto';
import { JwtGuard } from '../../common/guards/jwt.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/role.decorator';
import { ApiRoles } from '../../common/decorators/api-roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Role } from '../../common/enums/role-enum';
import { DeviceStatus } from './enums/device-status.enum';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

@Controller('devices')
@UseGuards(JwtGuard, RolesGuard)
@ApiTags('Devices')
@ApiBearerAuth('access-token')
export class DevicesController {
  constructor(private readonly devicesService: DevicesService) {}

  @Post('register')
  @ApiOperation({ summary: 'Register a device' })
  @ApiBody({ type: CreateDeviceDto })
  @ApiResponse({ status: 201, description: 'Device registered' })
  @ApiResponse({ status: 400, description: 'Invalid device data' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  async registerDevice(
    @Body() createDeviceDto: CreateDeviceDto,
    @CurrentUser('sub') userId: string,
  ) {
    return this.devicesService.registerDevice({
      hardwareSerial: createDeviceDto.hardwareSerial,
      // Fallback to the authenticated user if not explicitly provided
      registeredBy: createDeviceDto.registeredBy ?? userId,
    });
  }

  @Post('pair')
  @ApiOperation({ summary: 'Pair a device with a driver' })
  @ApiBody({ type: PairDeviceDto })
  @ApiResponse({ status: 201, description: 'Device paired' })
  @ApiResponse({ status: 400, description: 'Invalid pairing data' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.RESPONDER, Role.DRIVER)
  @ApiRoles(Role.ADMIN, Role.RESPONDER, Role.DRIVER)
  async pairDevice(
    @Body() pairDeviceDto: PairDeviceDto,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: Role,
  ) {
    // SECURITY: Drivers can only pair devices to THEMSELVES.
    // Admins/Responders can pair a device to a specific driver.
    const targetDriverId =
      role === Role.DRIVER ? userId : pairDeviceDto.driverId;

    if (!targetDriverId) {
      throw new ForbiddenException('Driver ID is required');
    }

    return this.devicesService.pairDevice({
      deviceId: pairDeviceDto.deviceId,
      hardwareSerial: pairDeviceDto.hardwareSerial,
      driverId: targetDriverId,
      pairedBy: userId, // Audit: track who actually clicked the button
    });
  }

  @Get('me')
  @ApiOperation({ summary: "Get the current driver's connected device" })
  @ApiResponse({
    status: 200,
    description:
      'Device returned, or null when the driver has never paired a device',
    schema: {
      type: 'object',
      nullable: true,
      properties: {
        deviceId: { type: 'string', format: 'uuid' },
        hardwareSerial: { type: 'string', example: 'BANTAI-CAM-000123' },
        deviceStatus: {
          type: 'string',
          enum: ['paired', 'reported_lost'],
          example: 'paired',
        },
        pairedAt: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          example: '2026-10-22T09:15:00.000Z',
        },
      },
    },
  })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.DRIVER)
  @ApiRoles(Role.DRIVER)
  async getMyDevice(@CurrentUser('sub') driverId: string) {
    return this.devicesService.getConnectedDeviceForDriver(driverId);
  }

  @Post(':deviceId/unpair')
  @ApiOperation({ summary: 'Unpair a device' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 201, description: 'Device unpaired' })
  @ApiResponse({ status: 400, description: 'Invalid device ID' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.RESPONDER)
  @ApiRoles(Role.ADMIN, Role.RESPONDER)
  async unpairDevice(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @CurrentUser('sub') userId: string,
  ) {
    // SECURITY: unpairedBy comes from JWT, not body
    return this.devicesService.unpairDevice(deviceId, userId);
  }

  @Post(':deviceId/report-lost')
  @ApiOperation({ summary: 'Report a device as lost' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 201, description: 'Device reported lost' })
  @ApiResponse({ status: 400, description: 'Invalid device ID' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.RESPONDER)
  @ApiRoles(Role.ADMIN, Role.RESPONDER)
  async reportLostDevice(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
    @CurrentUser('sub') userId: string,
  ) {
    // SECURITY: reportedBy comes from JWT, not body
    return this.devicesService.reportLost(deviceId, userId);
  }

  @Post(':deviceId/decommission')
  @ApiOperation({ summary: 'Decommission a device' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 201, description: 'Device decommissioned' })
  @ApiResponse({ status: 400, description: 'Invalid device ID' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  async decommissionDevice(@Param('deviceId', ParseUUIDPipe) deviceId: string) {
    return this.devicesService.decommissionDevice(deviceId);
  }

  @Get(':deviceId')
  @ApiOperation({ summary: 'Get a device by ID' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 200, description: 'Device returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  @Roles(Role.ADMIN, Role.RESPONDER, Role.DRIVER)
  @ApiRoles(Role.ADMIN, Role.RESPONDER, Role.DRIVER)
  async getDevice(@Param('deviceId', ParseUUIDPipe) deviceId: string) {
    const device = await this.devicesService.getDeviceById(deviceId);
    if (!device) {
      throw new NotFoundException(`Device not found`); // FIXED: 500 -> 404
    }
    return device;
  }

  @Get('status/:status')
  @ApiOperation({ summary: 'List devices by status' })
  @ApiParam({ name: 'status', description: 'Device status' })
  @ApiResponse({ status: 200, description: 'Devices returned' })
  @ApiResponse({ status: 400, description: 'Invalid status' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  async getDevicesByStatus(
    @Param('status', new ParseEnumPipe(DeviceStatus)) status: DeviceStatus,
  ) {
    return this.devicesService.getDevicesByStatus(status);
  }

  @Get('driver/:driverId')
  @ApiOperation({ summary: 'List devices paired with a driver' })
  @ApiParam({ name: 'driverId', description: 'Driver UUID' })
  @ApiResponse({ status: 200, description: 'Devices returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Driver not found' })
  @Roles(Role.ADMIN, Role.DRIVER)
  @ApiRoles(Role.ADMIN, Role.DRIVER)
  async getDevicesByDriver(
    @Param('driverId', ParseUUIDPipe) driverId: string,
    @CurrentUser('sub') userId: string,
    @CurrentUser('role') role: Role,
  ) {
    // SECURITY: Drivers can only see their own devices
    if (role === Role.DRIVER && driverId !== userId) {
      throw new ForbiddenException('You can only view your own devices');
    }
    return this.devicesService.getDevicesByDriver(driverId);
  }

  @Post(':deviceId/heartbeat')
  @ApiOperation({ summary: 'Update a device heartbeat' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 201, description: 'Heartbeat updated' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  @Roles(Role.DRIVER)
  @ApiRoles(Role.DRIVER)
  async updateDeviceHeartbeat(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ) {
    return this.devicesService.updateHeartbeat(deviceId);
  }

  @Get(':deviceId/history')
  @ApiOperation({ summary: 'Get device pairing history' })
  @ApiParam({ name: 'deviceId', description: 'Device UUID' })
  @ApiResponse({ status: 200, description: 'Pairing history returned' })
  @ApiResponse({ status: 401, description: 'Unauthorized' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  @Roles(Role.ADMIN, Role.SUPER)
  @ApiRoles(Role.ADMIN, Role.SUPER)
  async getDevicePairingHistory(
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ) {
    return this.devicesService.getDevicePairingHistory(deviceId);
  }
}
