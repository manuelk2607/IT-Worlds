import {neon} from '@neondatabase/serverless';
import {PostgresAuthStore} from '@worlds-hub/auth/postgres-store';
import type {Session} from '@worlds-hub/auth/store';
import {backchannelLogout,callback,logout,session,startLogin,startLoginLink,sameOrigin,readCookie,type AuthConfig} from '@worlds-hub/auth';
import {receiveSessionRevocation,sessionEventPublicKey,sessionRevocationPath} from '@worlds-hub/auth/session-revocation';
import {takeAuthAttempt,type AuthAttempt} from './worlds-maintenance.ts';
import {parseSessionData} from '@neondatabase/auth/server';
import type {Env} from './index.ts';
import {isITWorldsProductionTarget,parseWorldsLinkTarget,WORLDS_PRODUCTION_ORIGIN} from './worlds-production.ts';
import {accountPath,allowAccountReturn,localizedAccountReturn} from '../src/lib/account-return.ts';

export interface AppIdentity {user:{id:string;name:string;email:string};source:'legacy'|'worlds';csrf?:string;cookies:string[]}
export const worldsReply=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Robots-Tag':'noindex','X-Content-Type-Options':'nosniff'}});
const reply=worldsReply;
export const worldsSessionEventKey=(env:Env)=>sessionEventPublicKey(env.WORLDS_HUB_SESSION_EVENT_JWK);
const productionSelfService=(env:Env)=>env.WORLDS_ORIGIN===WORLDS_PRODUCTION_ORIGIN&&env.WORLDS_LINK_SELF_SERVICE==='true';
export function worldsLinkEnabled(env:Env){
 if(env.WORLDS_AUTH_ENABLED!=='true'||env.WORLDS_LINK_ENABLED!=='true'||env.WORLDS_REAUTH_VERIFIED!=='true'||env.WORLDS_PILOT_ONLY)return false;
 if(env.WORLDS_LINK_TARGET!==undefined)return !!parseWorldsLinkTarget(env.WORLDS_LINK_TARGET);
 return env.WORLDS_ORIGIN!==WORLDS_PRODUCTION_ORIGIN||productionSelfService(env);
}
export function worldsLinkTarget(env:Env){
 return worldsLinkEnabled(env)&&!productionSelfService(env)?parseWorldsLinkTarget(env.WORLDS_LINK_TARGET):null;
}
export function worldsProfilesEnabled(env:Env){
 return env.WORLDS_AUTH_ENABLED==='true'&&env.WORLDS_PROFILES_ENABLED==='true';
}
export function worldsConfig(env:Env):AuthConfig|null {
 if(env.WORLDS_AUTH_ENABLED!=='true')return null;
 if(!env.WORLDS_ORIGIN||!env.WORLDS_ISSUER||!env.WORLDS_CLIENT_ID)throw new Error('Incomplete Worlds configuration');
 const origin=new URL(env.WORLDS_ORIGIN);
 if(origin.protocol!=='https:'||origin.origin!==env.WORLDS_ORIGIN)throw new Error('Invalid Worlds origin');
 const sessionEventKey=worldsSessionEventKey(env);
 if(origin.origin===WORLDS_PRODUCTION_ORIGIN&&
   (!isITWorldsProductionTarget(env)||(worldsLinkEnabled(env)&&!sessionEventKey))){
  throw new Error('Invalid Worlds production target');
 }
 const sql=neon(env.DATABASE_URL);
 return {origin:origin.origin,issuer:env.WORLDS_ISSUER,clientId:env.WORLDS_CLIENT_ID,resource:env.WORLDS_RESOURCE,
  algorithm:'EdDSA',reauthEnabled:worldsLinkEnabled(env),store:new PostgresAuthStore((text,values)=>sql.query(text,values),!!sessionEventKey),
  localePreference:env.WORLDS_LOCALE&&{service:env.WORLDS_LOCALE,returnPath:localizedAccountReturn},
  returnPaths:['/konto/','/en/konto/','/fortschritt/','/en/fortschritt/'],signedOutPaths:{de:'/konto/',en:'/en/konto/'}};
}
function linkAvailable(env:Env,central:Session|null,state:string|null){
 const target=worldsLinkTarget(env);
 return !!central&&state==='ACCOUNT_LINK_REQUIRED'&&worldsLinkEnabled(env)&&(!target||central.sub===target.subject);
}
async function accountState(central:Session|null,env:Env){
 if(!central)return null;
 const account=await resolveWorldsIdentity(central,env);
 return account instanceof Response?(await account.json() as {error:string}).error:'LINKED';
}
export async function legacyProofAvailable(request:Request,env:Env){
 if(!worldsLinkEnabled(env)||!env.NEON_AUTH_BASE_URL)return false;
 const config=worldsConfig(env);
 if(!config||new URL(request.url).origin!==config.origin)return false;
 const central=await session(request,config);
 return linkAvailable(env,central,await accountState(central,env));
}
export async function worldsRoute(request:Request,env:Env):Promise<Response|null>{
 const url=new URL(request.url);
 if(!url.pathname.startsWith('/auth/')&&url.pathname!=='/api/worlds/status')return null;
 try{
  const config=worldsConfig(env);if(!config)return url.pathname==='/api/worlds/status'?reply({enabled:false}):reply({error:'NOT_FOUND'},404);
  if(url.pathname===sessionRevocationPath){
   const key=worldsSessionEventKey(env),store=config.store;
   if(!key||!(store instanceof PostgresAuthStore))return reply({error:'NOT_FOUND'},404);
   return receiveSessionRevocation(request,{
    signer:'https://worlds-hub.maki26.workers.dev',audience:config.origin+sessionRevocationPath,identityIssuer:config.issuer,key,
   },event=>store.applySessionRevocation(event));
  }
  if(url.origin!==config.origin)return reply({error:'INVALID_ORIGIN'},403);
  if(url.pathname==='/api/worlds/status'){
   if(request.method!=='GET')return reply({error:'METHOD_NOT_ALLOWED'},405);
   const central=await session(request,config);
   const state=await accountState(central,env);
   const target=worldsLinkTarget(env);
   const linkEnabled=linkAvailable(env,central,state);
   const legacySignInAvailable=linkEnabled&&!!env.NEON_AUTH_BASE_URL;
   const legacyResetAvailable=!!env.NEON_AUTH_BASE_URL&&worldsLinkEnabled(env);
   const profileCreationAvailable=worldsProfilesEnabled(env)&&state==='ACCOUNT_LINK_REQUIRED'&&(!target||central?.sub!==target.subject);
   return reply({enabled:true,authenticated:!!central,accountState:state,csrf:central?.csrf,linkEnabled,legacySignInAvailable,legacyResetAvailable,
    ...(profileCreationAvailable?{profileCreationAvailable}:{})});
  }
  const linkStart=url.pathname==='/auth/start';
  if(linkStart&&request.method!=='GET')return reply({error:'METHOD_NOT_ALLOWED'},405);
  if(linkStart&&(request.headers.get('sec-fetch-mode')!=='navigate'||request.headers.get('sec-fetch-dest')!=='document'))return reply({error:'INVALID_NAVIGATION'},403);
  const purpose:AuthAttempt|null=(url.pathname==='/auth/login'||linkStart)?'login':url.pathname==='/auth/callback'?'callback':url.pathname==='/auth/backchannel-logout'?'backchannel':null;
  if(purpose){
   if(request.method!==(purpose==='callback'||linkStart?'GET':'POST'))return reply({error:'METHOD_NOT_ALLOWED'},405);
   if(purpose==='login'&&!linkStart&&!sameOrigin(request,config.origin))return reply({error:'INVALID_ORIGIN'},403);
   if(purpose==='callback'&&!/^[A-Za-z0-9_-]{32,128}$/.test(readCookie(request,'__Host-worlds-transaction')??''))return reply({error:'INVALID_TRANSACTION'},400);
   const {allowed,retryAfter}=await takeAuthAttempt(request,env,purpose);
   if(!allowed){
    const en=url.searchParams.get('ui_locales')==='en'||(url.searchParams.get('ui_locales')!=='de'&&/^en\b/i.test(request.headers.get('accept-language')??''));
    const message=en?'Too many sign-in attempts. Please try again shortly.':'Zu viele Anmeldeversuche. Bitte versuche es gleich erneut.';
    const response=purpose!=='backchannel'&&request.headers.get('accept')?.includes('text/html')
     ?new Response(message,{status:429,headers:{'Content-Type':'text/plain; charset=utf-8','Content-Language':en?'en':'de','Cache-Control':'no-store','X-Robots-Tag':'noindex','X-Content-Type-Options':'nosniff'}})
     :reply({error:'RATE_LIMITED'},429);
    response.headers.set('Retry-After',String(retryAfter));return response;
   }
  }
  let response:Response;
  if(purpose==='login'){
   const target=worldsLinkTarget(env);
   if(url.searchParams.get('reauth')==='1'&&config.reauthEnabled&&(target||productionSelfService(env))){
    const current=await session(request,config);
    if(!current||(target&&current.sub!==target.subject))return reply({error:'NOT_FOUND'},404);
   }
   const locale=url.searchParams.get('ui_locales')==='en'?'en':'de';
   const returnPath=allowAccountReturn(url.searchParams.get('next'),locale);
   const loginConfig={...config,returnPaths:[accountPath(locale,null),...(config.returnPaths??[]),...(returnPath?[returnPath]:[])]};
   response=await (linkStart?startLoginLink:startLogin)(request,loginConfig);
  }
  else if(url.pathname==='/auth/callback')response=await callback(request,config);
  else if(url.pathname==='/auth/logout')response=await logout(request,config);
  else if(url.pathname==='/auth/backchannel-logout')response=await backchannelLogout(request,config);
  else return reply({error:'NOT_FOUND'},404);
  response.headers.set('X-Robots-Tag','noindex');return response;
 }catch{return reply({error:'WORLDS_AUTH_UNAVAILABLE'},503);}
}
async function resolveWorldsIdentity(central:Session,env:Env):Promise<AppIdentity|Response>{
  const sql=neon(env.DATABASE_URL);
  // The verified issuer/sub are the only lookup keys; never email or browser IDs.
  // The restricted role cannot read the Auth directory. The narrow DB function
  // preserves local account deletion/bans on every request after linking.
  const [,rows]=await sql.transaction([
   sql`SELECT set_config('app.worlds_issuer',${central.issuer},true),set_config('app.worlds_subject',${central.sub},true)`,
   sql`SELECT local_user_id,public.worlds_account_active(local_user_id) AS active FROM public.worlds_identity_links WHERE issuer=${central.issuer} AND subject=${central.sub}`,
  ]);
  const id=rows[0]?.local_user_id;
  if(typeof id!=='string')return reply({error:'ACCOUNT_LINK_REQUIRED'},403);
  if(rows[0]?.active!==true)return reply({error:'ACCOUNT_UNAVAILABLE'},403);
  return {user:{id,name:central.name??'',email:central.email??''},source:'worlds',csrf:central.csrf,cookies:[]};
}
export async function resolveIdentity(request:Request,env:Env,legacy:()=>Promise<Response>):Promise<AppIdentity|Response>{
 const config=worldsConfig(env);
 if(config){
  if(new URL(request.url).origin!==config.origin)return reply({error:'INVALID_ORIGIN'},403);
  const central=await session(request,config);
  return central?resolveWorldsIdentity(central,env):reply({error:'UNAUTHENTICATED'},401);
 }
 if(env.WORLDS_PILOT_ONLY)return reply({error:'UNAUTHENTICATED'},401);
 const response=await legacy();if(!response.ok)return reply({error:'AUTH_UNAVAILABLE'},503);
 const parsed=parseSessionData(await response.json());
 if(!parsed.user||!parsed.session)return reply({error:'UNAUTHENTICATED'},401);
 return {user:{id:parsed.user.id,name:parsed.user.name,email:parsed.user.email},source:'legacy',cookies:response.headers.getSetCookie()};
}
export function identityResponse(identity:AppIdentity|Response){
 if(identity instanceof Response)return identity;
 const response=reply({user:identity.user,source:identity.source,csrf:identity.csrf});
 for(const cookie of identity.cookies)response.headers.append('Set-Cookie',cookie);
 return response;
}
