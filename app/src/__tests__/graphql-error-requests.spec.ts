import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  jest,
  test,
} from '@jest/globals';
import {
  Body,
  Controller,
  Inject,
  Module,
  Post,
  ServiceUnavailableException,
  UnauthorizedException,
  ValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { UserInputError } from '@nestjs/apollo';
import { ConfigModule } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { YalcEventService } from '@nestjs-yalc/event-manager/event.service.js';
import { getYalcGlobalEventEmitter } from '@nestjs-yalc/event-manager/global-emitter.js';
import {
  DefaultError,
  ON_DEFAULT_ERROR_EVENT,
} from '@nestjs-yalc/errors/default.error.js';
import type { ImprovedLoggerService } from '@nestjs-yalc/logger/logger-abstract.service.js';
import {
  Args,
  Field,
  GraphQLModule,
  InputType,
  Int,
  Query,
  Resolver,
} from '@nestjs/graphql';
import { Test } from '@nestjs/testing';
import { GraphQLError, GraphQLScalarType } from 'graphql';
import { IsEmail, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import request from 'supertest';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { UUIDScalar } from '@nestjs-yalc/graphql/scalars/uuid.scalar.js';
import { AppDependencyFactory } from '../app-imports.factory.js';
import { AppBootstrap } from '../app-bootstrap.helper.js';
import { SYSTEM_LOGGER_SERVICE } from '../def.const.js';
import { AppEvents } from '../app.events.js';

@InputType()
class Contact {
  @Field(() => String)
  @IsEmail({}, { message: 'Enter an email' })
  email!: string;

  @Field(() => String)
  @MinLength(3, { message: 'Name too short' })
  name!: string;
}

@InputType()
class Envelope {
  @Field(() => String)
  @MinLength(2, { message: 'Enter a message' })
  message!: string;

  @Field(() => Contact)
  @ValidateNested()
  @Type(() => Contact)
  contact!: Contact;
}

const uuid = new UUIDScalar();
const UUID = new GraphQLScalarType({
  name: 'UUID',
  parseValue: uuid.parseValue.bind(uuid),
  parseLiteral: uuid.parseLiteral.bind(uuid),
});

@Resolver()
class ExampleResolver {
  constructor(
    @Inject(YalcEventService) private readonly events: YalcEventService,
  ) {}

  @Query(() => String)
  eventFailure(@Args('status', { type: () => Int }) status: number): never {
    throw this.events.errorHttp('record.failed', status, {
      internalMessage: 'private diagnostic',
      data: { id: 'private record' },
      cause: new Error('private cause'),
      response: { message: 'Public failure' },
    });
  }

  @Query(() => String)
  validateEnvelope(@Args('input', { type: () => Envelope }) input: Envelope) {
    return input.message;
  }

  @Query(() => String)
  defaultContact(
    @Args(
      'input',
      { type: () => Contact },
      new ValidationPipe({ expectedType: Contact }),
    )
    input: unknown,
  ) {
    return String(input);
  }

  @Query(() => String)
  item(@Args('id', { type: () => UUID }) id: string) {
    return id;
  }

  @Query(() => String)
  countItems(@Args('count', { type: () => Int }) count: number) {
    return String(count);
  }

  @Query(() => String)
  example(@Args('kind', { type: () => String }) kind: string) {
    switch (kind) {
      case 'userInput':
        throw new UserInputError('Invalid input');
      case 'custom':
        throw new GraphQLError('Choose another name', {
          originalError: new Error('private cause'),
          extensions: { code: 'NAME_TAKEN', detail: 'diagnostic' },
        });
      case 'raw503':
        throw new ServiceUnavailableException('private Nest diagnostic');
      case 'domain':
        throw new YalcDomainError('UNAVAILABLE', 'Try again', {
          data: 'diagnostic',
        });
      case 'type':
        throw new TypeError('diagnostic');
      default:
        throw new TypeError('Unknown test case');
    }
  }
}

@Controller()
class ExampleController {
  @Post('validate')
  validate(@Body() input: Envelope) {
    return input;
  }
}

@Module({
  providers: [
    ExampleResolver,
    {
      provide: YalcEventService,
      inject: [EventEmitter2],
      useFactory: (emitter: EventEmitter2) =>
        new YalcEventService(
          logger as unknown as ImprovedLoggerService,
          emitter,
        ),
    },
  ],
  controllers: [ExampleController],
})
class ExampleModule {}

const logger = {
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};
// The installed subgraph's @tag directive requires Federation 2.
const register = GraphQLModule.forRootAsync.bind(GraphQLModule);
const registration = jest
  .spyOn(GraphQLModule, 'forRootAsync')
  .mockImplementation((options) =>
    register({
      ...options,
      useFactory: async (...args) => {
        const config = await options.useFactory!(...args);
        return {
          ...config,
          resolvers: { UUID },
          autoSchemaFile: { federation: 2 },
        };
      },
    }),
  );
const base = AppDependencyFactory('conf', [], [], [ExampleModule], {
  setupJwt: false,
});
registration.mockRestore();
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [() => ({ conf: { isDev: false, isTest: false } })],
    }),
    ...base.imports,
    ExampleModule,
  ],
  providers: [
    ...base.providers,
    { provide: SYSTEM_LOGGER_SERVICE, useValue: logger },
  ],
})
class ExampleApp {}

let app: INestApplication;
let bareApp: INestApplication;
let bootstrap: AppBootstrap;
const onRecordFailed = jest.fn();
const onDefaultError = jest.fn();

async function createApp() {
  const module = await Test.createTestingModule({
    imports: [ExampleApp],
  }).compile();
  return module.createNestApplication();
}

beforeAll(async () => {
  bareApp = await createApp();
  await bareApp.init();
  app = await createApp();
  bootstrap = new AppBootstrap('conf', ExampleApp, {
    skipMultiServerCheck: true,
  });
  // Exercise the same global pipes and exception filters with Apollo's Express adapter.
  bootstrap.setApp(Object.assign(app, { register: async () => {} }) as never);
  jest.spyOn(bootstrap, 'getModule').mockReturnValue(ExampleApp);
  await bootstrap.applyBootstrapGlobals();
  await app.init();
  const emitter = app.get(EventEmitter2);
  emitter.on('record.failed', onRecordFailed);
  getYalcGlobalEventEmitter().on(ON_DEFAULT_ERROR_EVENT, onDefaultError);
});
beforeEach(() => {
  jest.clearAllMocks();
});
afterAll(async () => {
  getYalcGlobalEventEmitter().off(ON_DEFAULT_ERROR_EVENT, onDefaultError);
  await bareApp?.close();
  await app?.close();
  bootstrap?.closeCleanup();
});

async function execute(query: string, variables = {}, server = app) {
  const result = await request(server.getHttpServer())
    .post('/graphql')
    .send({ query, variables });
  expect(result.body.errors).toHaveLength(1);
  return result.body.errors[0];
}

test.each([
  [404, 'NOT_FOUND', 'log'],
  [429, 'TOO_MANY_REQUESTS', 'warn'],
  [503, 'SERVICE_UNAVAILABLE', 'error'],
] as const)(
  'logs and emits a YalcEventService %i once',
  async (status, code, level) => {
    const error = await execute(`{ eventFailure(status: ${status}) }`);
    expectLogs(level);
    expect(onRecordFailed).toHaveBeenCalledTimes(1);
    expect(onRecordFailed).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'record.failed', level }),
    );
    expect(onDefaultError).not.toHaveBeenCalled();
    expect(error).toEqual({
      message: 'Public failure',
      extensions: { code, path: ['eventFailure'] },
    });
  },
);

function expectLogs(level?: 'log' | 'warn' | 'error') {
  expect(logger.log).toHaveBeenCalledTimes(level === 'log' ? 1 : 0);
  expect(logger.warn).toHaveBeenCalledTimes(level === 'warn' ? 1 : 0);
  expect(logger.error).toHaveBeenCalledTimes(level === 'error' ? 1 : 0);
}

test.each([
  [
    'query($id: UUID!) { item(id: $id) }',
    { id: 'abc' },
    'BAD_USER_INPUT',
    /Variable "\$id".*not a valid UUID/,
  ],
  ['{ item(id: "abc") }', {}, 'BAD_USER_INPUT', /not a valid UUID/],
  ['{', {}, 'GRAPHQL_PARSE_FAILED', /Syntax Error/],
  [
    '{ countItem }',
    {},
    'GRAPHQL_VALIDATION_FAILED',
    /Cannot query field "countItem"/,
  ],
  [
    'query($n: Int!) { countItems(count: $n) }',
    { n: 'abc' },
    'BAD_USER_INPUT',
    /Variable "\$n"/,
  ],
] as const)(
  'formats request errors for %s',
  async (query, variables, code, message) => {
    const error = await execute(query, variables);
    expect(error).toEqual({
      message: expect.stringMatching(message),
      extensions: { code },
    });
    expect(error.message).not.toContain('Did you mean');
    expectLogs();
  },
);

const maskedContextMessage = 'Internal server error';
const defaultContextError = new DefaultError(undefined, {
  response: { message: 'Try again' },
  eventEmitter: false,
});
test.each([
  [new Error('private diagnostic'), maskedContextMessage, 'error'],
  [
    Object.assign(new Error('private coded diagnostic'), {
      extensions: { code: 'BAD_USER_INPUT' },
    }),
    maskedContextMessage,
    'error',
  ],
  [new ServiceUnavailableException('private'), maskedContextMessage, 'error'],
  [new UnauthorizedException('Sign in'), 'Sign in', undefined],
  [defaultContextError, 'Try again', undefined],
  [new YalcDomainError('UNAVAILABLE', 'Try again'), 'Try again', undefined],
] as const)(
  'formats context failure %p and logs masked faults once',
  async (failure, message, level) => {
    app.get(EventEmitter2).once(AppEvents.BEFORE_GQL_CONTEXT_MIDDLEWARE, () => {
      throw failure;
    });
    const error = await execute('{ countItems(count: 1) }');
    expect(error.message).toBe(message);
    expectLogs(level);
  },
);

test.each([
  ['with bootstrap filters', () => app],
  ['without bootstrap filters', () => bareApp],
] as const)('logs a resolver TypeError once %s', async (_label, server) => {
  const error = await execute('{ example(kind: "type") }', {}, server());
  expect(error).toEqual({
    message: 'Internal server error',
    extensions: { code: 'INTERNAL_SERVER_ERROR', path: ['example'] },
  });
  expectLogs('error');
});

test.each([
  ['userInput', 'Invalid input', 'BAD_USER_INPUT', 'error'],
  ['custom', 'Choose another name', 'NAME_TAKEN', 'error'],
  ['raw503', 'Internal server error', 'INTERNAL_SERVER_ERROR', undefined],
  ['domain', 'Try again', 'INTERNAL_SERVER_ERROR', 'error'],
] as const)(
  'formats %s and leaves resolver logging to Nest',
  async (kind, message, code, level) => {
    const error = await execute(`{ example(kind: "${kind}") }`);
    expect(error).toEqual({ message, extensions: { code, path: ['example'] } });
    expectLogs(level);
  },
);

test('summarizes the default Nest validation-pipe messages in GraphQL', async () => {
  const error = await execute(
    '{ defaultContact(input: {email: "invalid", name: "x"}) }',
  );
  expect(error).toEqual({
    message: 'Enter an email, Name too short',
    extensions: { code: 'BAD_REQUEST', path: ['defaultContact'] },
  });
  expectLogs();
});

test('summarizes nested and message-named validation constraints in GraphQL', async () => {
  const error = await execute(
    '{ validateEnvelope(input: {message: "x", contact: {email: "invalid", name: "x"}}) }',
  );
  expect(error).toEqual({
    message: 'Enter a message, Enter an email, Name too short',
    extensions: { code: 'BAD_REQUEST', path: ['validateEnvelope'] },
  });
  expectLogs();
});

test('keeps the original REST validation field map', async () => {
  const input = { message: 'x', contact: { email: 'invalid', name: 'x' } };
  const response = await request(app.getHttpServer())
    .post('/validate')
    .send(input)
    .expect(400);
  expect(response.body).toEqual({
    message: {
      target: input,
      value: 'x',
      property: 'message',
      children: [],
      constraints: { minLength: 'Enter a message' },
    },
    contact: {
      target: input,
      value: input.contact,
      property: 'contact',
      children: [
        {
          target: input.contact,
          value: 'invalid',
          property: 'email',
          children: [],
          constraints: { isEmail: 'Enter an email' },
        },
        {
          target: input.contact,
          value: 'x',
          property: 'name',
          children: [],
          constraints: { minLength: 'Name too short' },
        },
      ],
    },
  });
  expectLogs();
});
