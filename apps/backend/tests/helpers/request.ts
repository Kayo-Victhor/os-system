import supertest from "supertest";
import { INITIAL_TENANT } from "../../src/domain/tenant.js";

/** Existing regression cases explicitly operate in the initial fixture company.
 * Context rejection tests use raw supertest, without these default headers. */
export default function request(app: Parameters<typeof supertest>[0]) {
  return supertest.agent(app).set("x-tenant-slug", INITIAL_TENANT.slug);
}
