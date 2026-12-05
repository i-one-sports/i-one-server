import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PLAYER_POSITION } from '@app/common';
import { RegisterOwnerUserDto, registerUserRequest } from './user.dto';

describe('registration DTO optional profile fields', () => {
  it.each([undefined, null, ''])(
    'allows phone, address, and DOB to be omitted (%s)',
    async (emptyValue) => {
      const user = plainToInstance(registerUserRequest, {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        nickname: 'ada',
        password: 'password123',
        position: PLAYER_POSITION.MIDFIELDER,
        location: { type: 'Point', coordinates: [0, 0] },
        height: 170,
        phoneNumber: emptyValue,
        address: emptyValue,
        dateOfBirth: emptyValue,
      });

      await expect(validate(user)).resolves.toHaveLength(0);
    },
  );

  it('allows an owner to register without a phone number', async () => {
    const user = plainToInstance(RegisterOwnerUserDto, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      password: 'password123',
    });

    await expect(validate(user)).resolves.toHaveLength(0);
  });

  it('still validates a supplied phone number and date of birth', async () => {
    const user = plainToInstance(registerUserRequest, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      nickname: 'ada',
      password: 'password123',
      position: PLAYER_POSITION.MIDFIELDER,
      location: { type: 'Point', coordinates: [0, 0] },
      height: 170,
      phoneNumber: 'not-a-phone',
      dateOfBirth: 'not-a-date',
    });

    const errors = await validate(user);
    expect(errors.map(({ property }) => property)).toEqual(
      expect.arrayContaining(['phoneNumber', 'dateOfBirth']),
    );
  });
});
