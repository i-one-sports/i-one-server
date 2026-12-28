import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PLAYER_POSITION } from '@app/common';
import { RegisterOwnerUserDto, UpdateUserDto, registerUserRequest } from './user.dto';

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

describe('player location at sign-up and on profile update', () => {
  const signUp = (location?: unknown) =>
    plainToInstance(registerUserRequest, {
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      nickname: 'ada',
      password: 'password123',
      position: PLAYER_POSITION.MIDFIELDER,
      ...(location === undefined ? {} : { location }),
    });

  it.each([
    ['left out', undefined],
    ['null', null],
  ])('allows sign-up with location %s', async (_label, location) => {
    await expect(validate(signUp(location))).resolves.toHaveLength(0);
  });

  it.each([
    ['a Lagos point', { type: 'Point', coordinates: [3.3792, 6.5244] }],
    ['coordinates without type', { coordinates: [3.3792, 6.5244] }],
    ['extra keys an older app may send', { type: 'Point', coordinates: [3.3792, 6.5244], address: 'Yaba' }],
  ])('accepts %s', async (_label, location) => {
    await expect(validate(signUp(location))).resolves.toHaveLength(0);
  });

  it.each([
    ['an empty object', {}],
    ['empty coordinates', { type: 'Point', coordinates: [] }],
    ['one coordinate', { coordinates: [3.3792] }],
    ['string coordinates', { coordinates: ['3.3792', '6.5244'] }],
    ['latitude out of range', { coordinates: [3.3792, 96.5] }],
    ['longitude out of range', { coordinates: [183.4, 6.5] }],
    ['a type other than Point', { type: 'Polygon', coordinates: [3.3792, 6.5244] }],
    ['a string', 'Lagos'],
  ])('refuses %s with a clear message', async (_label, location) => {
    const errors = await validate(signUp(location));
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('location');
    expect(Object.values(errors[0].constraints ?? {})[0]).toMatch(/coordinates/);
  });

  it('applies the same check on profile update', async () => {
    const bad = plainToInstance(UpdateUserDto, { location: { coordinates: [] } });
    const good = plainToInstance(UpdateUserDto, { location: { type: 'Point', coordinates: [3.4, 6.5] } });
    await expect(validate(bad)).resolves.toHaveLength(1);
    await expect(validate(good)).resolves.toHaveLength(0);
  });
});
