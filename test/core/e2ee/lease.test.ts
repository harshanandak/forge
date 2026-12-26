import {test,expect} from "bun:test"
import {inspect} from "node:util"
import {memoryLeases} from "../../../src/core/e2ee/lease.ts"
const req={deviceId:"a",digest:"a".repeat(64),level:1,seconds:300} as const
const planted=crypto.randomUUID()
function setup(){
let now=1
const port=memoryLeases({use:fn=>fn(new TextEncoder().encode(planted))},()=>now)
const lease=port.lease(req)
return {port,lease,set:(time:number)=>{now=time},use:(binding=req)=>lease.use(binding,bytes=>new TextDecoder().decode(bytes)===planted)}
}
test("changed code digest",()=>{const {lease}=setup();expect(()=>lease.use({...req,digest:"b".repeat(64)},Boolean)).toThrow("SECRET_DIGEST_MISMATCH")})
test("wrong device",()=>{const {lease}=setup();expect(()=>lease.use({...req,deviceId:"b"},Boolean)).toThrow("SECRET_APPROVAL_REQUIRED")})
test("exact expiry",()=>{const {set,use}=setup();set(300999);expect(use()).toBeTrue();set(301000);expect(use).toThrow("SECRET_LEASE_EXPIRED")})
test("clock rollback",()=>{const {set,use}=setup();set(20);use();set(19);expect(use).toThrow("SECRET_LEASE_EXPIRED");set(21);expect(use).toThrow()})
test("revoke",()=>{const {port,lease,use}=setup();port.revoke(lease.id);expect(use).toThrow("SECRET_LEASE_EXPIRED")})
test("redacted lease and failure",()=>{const {port,lease,use}=setup();port.revoke(lease.id);try{use()}catch(error){expect(inspect([port,lease,error])+JSON.stringify([port,lease,error])).not.toContain(planted);expect(error).toMatchObject({error:{retry:"never"}})}})
test("limits and unsupported levels",()=>{const {port}=setup();for(const seconds of [299,901,NaN,300.5])expect(()=>port.lease({...req,seconds})).toThrow();expect(port.lease({...req,seconds:900})).toBeDefined()
expect(()=>port.lease({...req,level:2})).toThrow("SECRET_APPROVAL_REQUIRED")
expect(()=>port.lease({...req,level:3})).toThrow("SECRET_HOST_NOT_ALLOWED")})
test("malformed digest",()=>{expect(()=>setup().port.lease({...req,digest:"bad"})).toThrow("SECRET_DIGEST_MISMATCH")})
test("consumer error is redacted",()=>{expect(()=>setup().lease.use(req,()=>{throw new Error(planted)})).toThrow("SECRET_APPROVAL_REQUIRED")})
