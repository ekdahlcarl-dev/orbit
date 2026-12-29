import test from "node:test";
import assert from "node:assert/strict";
import { rootCertificates } from "node:tls";
import { databasePoolOptions } from "./db";

const url = "postgresql://runtime:password@pooler.example.com:6543/postgres?sslmode=verify-full";
test("cloud database CA preserves TLS chain and hostname verification", () => {
  const options = databasePoolOptions(url, true, rootCertificates[0]);
  assert.deepEqual(options.ssl, { ca: rootCertificates[0].trim(), rejectUnauthorized: true });
  assert.equal(new URL(options.connectionString!).searchParams.has("sslmode"), false);
  assert.equal(new URL(options.connectionString!).hostname, "pooler.example.com");
  assert.equal(options.max, 2);
});
test("cloud CA refuses SSL downgrades and conflicting parameters", () => {
  assert.throws(() => databasePoolOptions(url.replace("verify-full", "require"), true, rootCertificates[0]), /verify-full/);
  assert.throws(() => databasePoolOptions(url.replace("verify-full", "require"), true), /verify-full/);
  assert.equal(databasePoolOptions(url, true).connectionString, url);
  assert.throws(() => databasePoolOptions(url+"&sslrootcert=x", true, rootCertificates[0]), /conflicting/);
  assert.throws(() => databasePoolOptions(url, true, "not a certificate"), /valid CA/);
});
test("existing local database connection is unchanged", () => {
  assert.deepEqual(databasePoolOptions(url, false), {connectionString:url,max:10});
});
