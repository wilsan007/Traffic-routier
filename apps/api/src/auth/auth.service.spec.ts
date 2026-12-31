import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { AlertsGateway } from '../alerts/alerts.gateway';
import { LiveGateway } from '../live/live.gateway';
import { OpsGateway } from '../ops/ops.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit/audit.service';

describe('AuthService', () => {
  let service: AuthService;
  let prisma: { user: { findUnique: jest.Mock } };
  let jwt: { signAsync: jest.Mock; verifyAsync: jest.Mock };
  let audit: { log: jest.Mock };
  let config: { get: jest.Mock };

  beforeEach(async () => {
    prisma = { user: { findUnique: jest.fn() } };
    jwt = {
      signAsync: jest.fn().mockResolvedValue('mock-token'),
      verifyAsync: jest.fn().mockResolvedValue({ sub: '1', type: 'refresh' }),
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    config = { get: jest.fn().mockReturnValue('test-secret') };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
        { provide: AuditService, useValue: audit },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should throw UnauthorizedException if user not found', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.login('test@test.com', 'pass')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('should throw UnauthorizedException if user is inactive', async () => {
    const hash = await argon2.hash('Password123!');
    prisma.user.findUnique.mockResolvedValue({
      id: '1',
      email: 'test@test.com',
      passwordHash: hash,
      active: false,
      role: 'OFFICER',
    });
    await expect(service.login('test@test.com', 'Password123!')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('should throw UnauthorizedException if password is wrong', async () => {
    const hash = await argon2.hash('Password123!');
    prisma.user.findUnique.mockResolvedValue({
      id: '1',
      email: 'test@test.com',
      passwordHash: hash,
      active: true,
      role: 'OFFICER',
    });
    await expect(service.login('test@test.com', 'wrong-password')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('should return accessToken and user on successful login', async () => {
    const hash = await argon2.hash('Password123!');
    const mockUser = {
      id: '1',
      email: 'test@test.com',
      passwordHash: hash,
      active: true,
      role: 'OFFICER',
      firstName: 'Test',
      lastName: 'User',
      badgeNumber: 'BADGE-001',
    };
    prisma.user.findUnique.mockResolvedValue(mockUser);

    const result = await service.login('test@test.com', 'Password123!', '127.0.0.1');

    expect(result.accessToken).toBe('mock-token');
    expect(result.user.email).toBe('test@test.com');
    expect(result.user.firstName).toBe('Test');
    expect(jwt.signAsync).toHaveBeenCalledWith({
      sub: '1',
      email: 'test@test.com',
      role: 'OFFICER',
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LOGIN', userId: '1', ipAddress: '127.0.0.1' }),
    );
  });

  it('should hash a password', async () => {
    const hash = await AuthService.hashPassword('mypassword');
    expect(await argon2.verify(hash, 'mypassword')).toBe(true);
  });

  it('should refresh token successfully', async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: '1',
      email: 'test@test.com',
      active: true,
      role: 'OFFICER',
    });

    const result = await service.refresh('valid-refresh-token');

    expect(result.accessToken).toBe('mock-token');
    expect(jwt.verifyAsync).toHaveBeenCalled();
  });

  it('should throw on invalid refresh token', async () => {
    jwt.verifyAsync.mockRejectedValue(new Error('invalid'));
    await expect(service.refresh('invalid-token')).rejects.toThrow(
      UnauthorizedException,
    );
  });

  describe('connexion via Supabase', () => {
    const local = {
      id: '1',
      email: 'agent@test.com',
      passwordHash: 'x',
      firstName: 'A',
      lastName: 'B',
      badgeNumber: null,
      role: 'SUPERVISOR',
      active: true,
    };
    let user: { findUnique: jest.Mock; findMany: jest.Mock; update: jest.Mock; upsert: jest.Mock };
    let fetchSpy: jest.SpyInstance;

    const supabaseReturns = (data: Record<string, unknown>) =>
      fetchSpy.mockResolvedValue({
        ok: true,
        json: async () => ({ user: { id: 'sb-1', email: 'agent@test.com', ...data } }),
      } as Response);

    beforeEach(() => {
      user = Object.assign(prisma.user, {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(({ data }) => Promise.resolve({ ...local, ...data })),
        upsert: jest.fn(({ create }) => Promise.resolve({ id: '2', active: true, ...create })),
      });
      fetchSpy = jest.spyOn(global, 'fetch');
    });

    afterEach(() => fetchSpy.mockRestore());

    it('crée un compte OFFICER sans tenir compte du rôle de user_metadata', async () => {
      supabaseReturns({ user_metadata: { role: 'ADMIN', first_name: 'Ali' } });
      const result = await service.login('agent@test.com', 'Password123!');
      expect(result.user.role).toBe('OFFICER');
      expect(result.user.firstName).toBe('Ali');
      expect(user.upsert.mock.calls[0][0].update).toEqual({});
    });

    it('crée un compte avec le rôle de app_metadata', async () => {
      supabaseReturns({ app_metadata: { role: 'auditor' }, user_metadata: { role: 'ADMIN' } });
      const result = await service.login('agent@test.com', 'Password123!');
      expect(result.user.role).toBe('AUDITOR');
    });

    it.each([
      ['absent', {}],
      ['inconnu', { role: 'superuser' }],
    ])('conserve le rôle local si app_metadata.role est %s', async (_cas, app_metadata) => {
      user.findMany.mockResolvedValue([local]);
      supabaseReturns({ app_metadata, user_metadata: { role: 'ADMIN' } });
      const result = await service.login('agent@test.com', 'Password123!');
      expect(result.user.role).toBe('SUPERVISOR');
      expect(user.update).not.toHaveBeenCalled();
      expect(user.upsert).not.toHaveBeenCalled();
    });

    it('applique le rôle de app_metadata à un compte existant, sans toucher à active', async () => {
      user.findMany.mockResolvedValue([local]);
      supabaseReturns({ app_metadata: { role: 'CASHIER' } });
      const result = await service.login('agent@test.com', 'Password123!');
      expect(result.user.role).toBe('CASHIER');
      expect(user.update).toHaveBeenCalledWith({ where: { id: '1' }, data: { role: 'CASHIER' } });
    });

    it.each(['agent@test.com', 'AGENT@Test.com'])(
      'refuse un compte désactivé sans le modifier (saisie %s)',
      async (typed) => {
        user.findMany.mockResolvedValue([{ ...local, email: 'Agent@test.com', active: false }]);
        supabaseReturns({ app_metadata: { role: 'ADMIN' } });
        await expect(service.login(typed, 'Password123!')).rejects.toThrow(UnauthorizedException);
        expect(user.update).not.toHaveBeenCalled();
        expect(user.upsert).not.toHaveBeenCalled();
        expect(jwt.signAsync).not.toHaveBeenCalled();
      },
    );

    it("ne confond pas deux adresses à cause d'un joker de la recherche", async () => {
      user.findMany.mockResolvedValue([{ ...local, email: 'aXb@test.com', role: 'ADMIN' }]);
      supabaseReturns({ email: 'a_b@test.com' });
      const result = await service.login('a_b@test.com', 'Password123!');
      expect(result.user).toMatchObject({ email: 'a_b@test.com', role: 'OFFICER' });
    });
  });

  describe('séparation des jetons quand JWT_REFRESH_SECRET est absent', () => {
    const secret = 'shared-secret-for-tests';
    const realJwt = new JwtService({ secret });
    let tokens: { accessToken: string; refreshToken: string };

    beforeEach(async () => {
      config.get.mockImplementation((key: string) => (key === 'JWT_SECRET' ? secret : undefined));
      jwt.signAsync.mockImplementation((payload, options) => realJwt.signAsync(payload, options));
      jwt.verifyAsync.mockImplementation((token, options) => realJwt.verifyAsync(token, options));
      prisma.user.findUnique.mockResolvedValue({
        id: '1',
        email: 'test@test.com',
        passwordHash: await argon2.hash('Password123!'),
        active: true,
        role: 'OFFICER',
      });
      tokens = await service.login('test@test.com', 'Password123!');
    });

    it("l'API HTTP n'accepte que le jeton d'accès", async () => {
      const strategy = new JwtStrategy(config as unknown as ConfigService);
      // La signature du jeton de rafraîchissement est valide : seul le type protège.
      await expect(strategy.validate(realJwt.verify(tokens.refreshToken))).rejects.toThrow(
        UnauthorizedException,
      );
      await expect(strategy.validate(realJwt.verify(tokens.accessToken))).resolves.toMatchObject({
        userId: '1',
        role: 'OFFICER',
      });
    });

    it.each([
      ['alerts', AlertsGateway],
      ['live', LiveGateway],
      ['ops', OpsGateway],
    ])("la passerelle %s n'accepte que le jeton d'accès", (_nom, Gateway) => {
      const gateway = new Gateway(realJwt);
      const connect = (token: string) => {
        const client = { id: 's', data: {}, handshake: { auth: { token } }, disconnect: jest.fn() };
        gateway.handleConnection(client as never);
        return client.disconnect;
      };
      expect(connect(tokens.refreshToken)).toHaveBeenCalledWith(true);
      expect(connect(tokens.accessToken)).not.toHaveBeenCalled();
    });

    it("le rafraîchissement refuse un jeton d'accès", async () => {
      await expect(service.refresh(tokens.accessToken)).rejects.toThrow(UnauthorizedException);
      await expect(service.refresh(tokens.refreshToken)).resolves.toHaveProperty('accessToken');
    });
  });
});
