import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/http';
import { PROJECT_PICKER_ACTION } from '../../../mcp/oauth/project-picker-page';
import { clientMetadataUnavailableResponse } from '../../oauth/client-metadata-unavailable';
import { OAuthServerFault } from '../../oauth/oauth-server-fault';
import { pickerGet } from './authorize-project-get';
import { pickerPost } from './authorize-project-post';

const clientOutage = () =>
  Effect.annotateCurrentSpan({
    'error.type': 'ClientMetadataUnavailable',
  }).pipe(Effect.as(clientMetadataUnavailableResponse()));

const serverFault = (cause: unknown) =>
  Effect.fail(OAuthServerFault.make({ endpoint: 'authorize.project', cause }));

// The client's metadata host being down is answered inside the span; a store
// or Neon API failure, or anything unexpected, escapes it to Sentry as the
// OAuth `server_error`.
const get = pickerGet.pipe(
  Effect.catchTags({ ClientMetadataUnavailable: clientOutage }),
  Effect.catchDefect(serverFault),
  Effect.withSpan('OAuthAuthorize.projectPicker'),
);

const post = pickerPost.pipe(
  Effect.catchTags({ ClientMetadataUnavailable: clientOutage }),
  Effect.catchDefect(serverFault),
  Effect.withSpan('OAuthAuthorize.chooseProject'),
);

export const AuthorizeProjectRoutes = Layer.mergeAll(
  HttpRouter.add('GET', PROJECT_PICKER_ACTION, get),
  HttpRouter.add('POST', PROJECT_PICKER_ACTION, post),
);
