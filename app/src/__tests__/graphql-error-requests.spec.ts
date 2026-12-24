import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  jest,
  test,
} from '@jest/globals';
import {
  Controller,
  Get,
  Module,
  NotFoundException,
  ValidationPipe,
  type INestApplication,
} from '@nestjs/common';
import { UserInputError } from '@nestjs/apollo';
import { ConfigModule } from '@nestjs/config';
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
import { IsEmail, MinLength } from 'class-validator';
import request from 'supertest';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { UUIDScalar } from '@nestjs-yalc/graphql/scalars/uuid.scalar.js';
import { NotFoundError } from '@nestjs-yalc/errors/error.class.js';
import { AppDependencyFactory } from '../app-imports.factory.js';
import { AppBootstrap } from '../app-bootstrap.helper.js';
import { SYSTEM_LOGGER_SERVICE } from '../def.const.js';

@InputType()
class Contact {
  @Field(() => String)
  @IsEmail({}, { message: 'Enter an email' })
  email!: string;

  @Field(() => String)
  @MinLength(3, { message: 'Name too short' })
  name!: string;
}

const uuid = new UUIDScalar();
const UUID = new GraphQLScalarType({
  name: 'UUID',
  parseValue: uuid.parseValue.bind(uuid),
  parseLiteral: uuid.parseLiteral.bind(uuid),
});

@Resolver()
class ExampleResolver {
  @Query(() => String)
  validateContact(@Args('input', { type: () => Contact }) input: Contact) {
    return input.name;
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
      case 'logged':
        throw new NotFoundError('diagnostic', {
          response: { message: 'Record missing' },
          logger: { instance: logger, level: 'warn' },
          eventEmitter: false,
        });
      case 'userInput':
        throw new UserInputError('Invalid input');
      case 'custom':
        throw new GraphQLError('Choose another name', {
          extensions: { code: 'NAME_TAKEN', detail: 'diagnostic' },
        });
      case 'missing':
        throw new NotFoundException('Item missing');
      case 'mapped':
        throw new NotFoundError('diagnostic', {
          response: { message: 'Record missing' },
          logger: false,
          eventEmitter: false,
        });
      case 'domainWithStatus':
        throw Object.assign(
          new YalcDomainError('RECORD_MISSING', 'Record missing'),
          {
            getStatus: () => 404,
          },
        );
      case 'domain500':
      case 'domain503':
        throw Object.assign(new YalcDomainError('UNAVAILABLE', 'Try again'), {
          getStatus: () => (kind === 'domain500' ? 500 : 503),
        });
      case 'domain':
        throw new YalcDomainError('UNAVAILABLE', 'Try again', {
          data: 'diagnostic',
        });
      case 'type':
        throw new TypeError('diagnostic');
      default:
        throw new Error('diagnostic');
    }
  }
}

@Controller()
class ExampleController {
  @Get('missing')
  missing() {
    throw new NotFoundException('Item missing');
  }
}

@Module({ providers: [ExampleResolver], controllers: [ExampleController] })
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
let bootstrap: AppBootstrap;
beforeAll(async () => {
  const module = await Test.createTestingModule({
    imports: [ExampleApp],
  }).compile();
  app = module.createNestApplication();
  bootstrap = new AppBootstrap('conf', ExampleApp, {
    skipMultiServerCheck: true,
  });
  // Exercise the same global pipes and exception filters with Apollo's Express adapter.
  bootstrap.setApp(Object.assign(app, { register: async () => {} }) as never);
  jest.spyOn(bootstrap, 'getModule').mockReturnValue(ExampleApp);
  await bootstrap.applyBootstrapGlobals();
  await app.init();
});
beforeEach(() => jest.clearAllMocks());
afterAll(async () => {
  await app?.close();
  bootstrap?.closeCleanup();
});

async function execute(query: string, variables = {}) {
  const result = await request(app.getHttpServer())
    .post('/graphql')
    .send({ query, variables });
  expect(result.body.errors).toHaveLength(1);
  return result.body.errors[0];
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
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  },
);

test.each([
  ['logged', 'Record missing', 'NOT_FOUND'],
  ['userInput', 'Invalid input', 'BAD_USER_INPUT'],
  ['custom', 'Choose another name', 'NAME_TAKEN'],
  ['missing', 'Item missing', 'NOT_FOUND'],
  ['mapped', 'Record missing', 'NOT_FOUND'],
  ['domainWithStatus', 'Record missing', 'NOT_FOUND'],
  ['domain500', 'Try again', 'INTERNAL_SERVER_ERROR'],
  ['domain503', 'Try again', 'SERVICE_UNAVAILABLE'],
  ['domain', 'Try again', 'INTERNAL_SERVER_ERROR'],
  ['type', 'Internal server error', 'INTERNAL_SERVER_ERROR'],
  ['unexpected', 'Internal server error', 'INTERNAL_SERVER_ERROR'],
])('formats and logs %s once', async (kind, message, code) => {
  const error = await execute('{ example(kind: "' + kind + '") }');
  expect(error).toEqual({ message, extensions: { code, path: ['example'] } });
  const serverError =
    code === 'INTERNAL_SERVER_ERROR' || code === 'SERVICE_UNAVAILABLE';
  expect(logger.error).toHaveBeenCalledTimes(serverError ? 1 : 0);
  expect(logger.warn).toHaveBeenCalledTimes(serverError ? 0 : 1);
});

test.each(['validateContact', 'defaultContact'])(
  'formats constraint messages from %s',
  async (field) => {
    const error = await execute(
      '{ ' + field + '(input: {email: "invalid", name: "x"}) }',
    );
    expect(error).toEqual({
      message: 'Enter an email, Name too short',
      extensions: { code: 'BAD_REQUEST', path: [field] },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  },
);

test('keeps Nest HTTP exception handling', async () => {
  const response = await request(app.getHttpServer())
    .get('/missing')
    .expect(404);
  expect(response.body.message).toBe('Item missing');
});
