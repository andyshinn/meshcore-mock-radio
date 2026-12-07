/**
 * Reply routing policy shared by servers (upstream src/helpers/RoutingPolicy.h:26-75 @ repeater-v1.18.0; not
 * in the fetched set — simple_repeater-MyMesh.cpp includes it at simple_repeater-MyMesh.h:39).
 *
 * IMPLEMENTED by the architect (pure functions). Owner after hand-off: repeater-core.
 */

/** `mesh::ReplyRoute` (upstream RoutingPolicy.h:29-34). */
export type ReplyRoute = 'path-return' | 'direct-supplied' | 'direct-out-path' | 'flood';

/** `mesh::chooseReplyRoute` (upstream RoutingPolicy.h:41-46). */
export function chooseReplyRoute(inboundIsFlood: boolean, haveSuppliedPath: boolean, haveOutPath: boolean): ReplyRoute {
  if (inboundIsFlood) return 'path-return';
  if (haveSuppliedPath) return 'direct-supplied';
  if (haveOutPath) return 'direct-out-path';
  return 'flood';
}

/** `mesh::ReplyScope` (upstream RoutingPolicy.h:51-55). */
export type ReplyScope = 'request' | 'default' | 'none';

/** `mesh::chooseReplyScope` (upstream RoutingPolicy.h:62-70). */
export function chooseReplyScope(
  requestScopeKnown: boolean,
  requestWasUnscopedFlood: boolean,
  defaultScopeKnown: boolean,
): ReplyScope {
  if (requestScopeKnown) return 'request';
  if (requestWasUnscopedFlood) return 'none'; // requester chose un-scoped, so mirror it
  if (defaultScopeKnown) return 'default';
  return 'none';
}
