import { Effect, Schema } from 'effect';
import { ApiRoutes, CallApiRequest } from './api-routes';
import {
  classifyDeployFunctionArgs,
  DeployFunctionRequest,
  deployFunctionSpanAttributes,
} from './deploy-function';
import type {
  DeployFunctionAnalytics,
  DeployFunctionSpanAttributes,
} from './deploy-function';

type ToolSpecificAnalytics = {
  readonly logProperties: Record<string, string>;
  readonly trackProperties: Record<string, string>;
  readonly spanAttributes: DeployFunctionSpanAttributes | undefined;
};

const EMPTY: ToolSpecificAnalytics = {
  logProperties: {},
  trackProperties: {},
  spanAttributes: undefined,
};

/**
 * Classifies tool-specific analytics properties. `call_api` route metadata
 * also enriches structured logs; `deploy_function` metadata stays on analytics
 * and the tool span so error-log snapshots stay unchanged.
 */
export const toolSpecificAnalytics = ({
  toolName,
  args,
}: {
  readonly toolName: string;
  readonly args: unknown;
}): Effect.Effect<ToolSpecificAnalytics, never, ApiRoutes> => {
  if (toolName === 'call_api') {
    return Effect.gen(function* () {
      const routes = yield* ApiRoutes;

      const route = yield* routes.forCall(
        Schema.decodeUnknownOption(CallApiRequest)(args),
      );

      return {
        logProperties: route,
        trackProperties: route,
        spanAttributes: undefined,
      };
    });
  }

  if (toolName === 'deploy_function') {
    const deploy: DeployFunctionAnalytics = classifyDeployFunctionArgs(
      Schema.decodeUnknownOption(DeployFunctionRequest)(args),
    );

    return Effect.succeed({
      logProperties: {},
      trackProperties: deploy,
      spanAttributes: deployFunctionSpanAttributes(deploy),
    });
  }

  return Effect.succeed(EMPTY);
};
