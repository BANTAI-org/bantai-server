import { Role } from '../../../common/enums/role-enum';
import { AccountStatusEnum } from '../enums/account-status.enum';

export interface UserAuthRow {
  id: string;
  password_hash: string;
  deleted_at: Date | null;
  must_change_password: boolean;
  role: Role;
  command_center_id: string | null;
  account_status: AccountStatusEnum | null; //flagged: added a null for now, but should be removed later on.
  email: string;
}
