import { BloodTypeEnum } from '../../responders/enums/blood-type.enum';
import { EmergencyContact } from '../../drivers/interfaces/driver-profile.entity';
import { ServiceProviderEnum } from '../../responders/enums/service-provider.enum';

export type DriverBriefVisibility = 'minimal' | 'full';

export interface DriverBrief {
  user_id: string;
  f_name: string;
  l_name: string;

  // ---- Only populated when visibility === 'full' ----
  m_name: string | null;
  m_number: string | null;
  avatar_url: string | null;
  blood_type: BloodTypeEnum | null;
  plate_number: string | null;
  date_of_birth: string | null;
  license_number: string | null;
  vehicle_model: string | null;
  vehicle_color: string | null;
  medical_conditions: string | null;
  emergency_contacts: EmergencyContact[] | null;

  service_provider: ServiceProviderEnum | null; // e.g. 'angkas', 'joyride'
  service_id: string | null;
  years_riding: number | null;

  visibility: DriverBriefVisibility;
}
