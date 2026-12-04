process.env.NODE_ENV = 'test';
// directConnection: the test Mongo is a single-node replica set (transactions).
process.env.TEST_MONGODB_URI ??= 'mongodb://localhost:27018/i-one-test?directConnection=true';
process.env.REDIS_HOST ??= 'localhost';
process.env.REDIS_PORT ??= '6380';
process.env.JWT_SECRET ??= 'test-secret';
process.env.USER_JWT_EXPIRATION ??= '86400';
process.env.PAYSTACK_SECRET_KEY ??= 'test-paystack-secret';
process.env.PAYSTACK_BASE_URL ??= 'http://localhost:9999';
process.env.AWS_REGION ??= 'us-east-1';
process.env.AWS_S3_BUCKET ??= 'i-one-test';
// Never use real push credentials from a developer's .env in tests.
process.env.PUSH_PROVIDER ??= 'noop';
