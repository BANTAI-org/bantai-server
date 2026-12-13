import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class GoogleSsoDto {
  @ApiProperty({
    example: 'eyJhbGciOiJSUzI1NiIs...',
    description: 'Google ID token from client-side sign-in',
  })
  @IsString()
  @IsNotEmpty()
  idToken!: string;
}

export class LinkGoogleSsoDto extends GoogleSsoDto {
  @ApiProperty({
    example: 'juan.dela.cruz@gmail.com',
    description:
      'The email on the signed-in account. Acts as a deliberate-action ' +
      'confirmation gate; the server additionally verifies that the Google ' +
      "ID token's email matches the account email before linking.",
    format: 'email',
    maxLength: 150,
  })
  @IsEmail()
  @MaxLength(150)
  email!: string;
}
