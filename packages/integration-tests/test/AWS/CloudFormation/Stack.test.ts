import * as AWS from "@alchemy.run/aws";
import { Stack as CfnStack, type StackProps } from "@alchemy.run/aws/CloudFormation";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as CloudFormation from "@distilled.cloud/aws/cloudformation";
import * as Provider from "alchemy/Provider";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { MinimumLogLevel } from "effect/References";
import * as Schedule from "effect/Schedule";

const { test } = Test.make({ providers: AWS.providers() });

const logLevel = Effect.provideService(MinimumLogLevel, process.env.DEBUG ? "Debug" : "Info");

class StackStillExists extends Data.TaggedError("StackStillExists") {}

/** Assert the stack is gone (reads as StackNotFound by name). */
const assertDeleted = Effect.fn(function* (stackName: string, region?: AWS.RegionID) {
  yield* CloudFormation.describeStacks({ StackName: stackName, region }).pipe(
    Effect.flatMap(() => Effect.fail(new StackStillExists())),
    Effect.retry({
      while: (e) => e._tag === "StackStillExists",
      schedule: Schedule.max([Schedule.exponential(500), Schedule.recurs(20)]),
    }),
    Effect.catchTag("StackNotFound", () => Effect.void),
  );
});

// A tiny, free template: a single SSM String parameter whose value is a
// template parameter, plus an output echoing the generated parameter name.
const template = JSON.stringify({
  Parameters: { Value: { Type: "String" } },
  Resources: {
    Param: {
      Type: "AWS::SSM::Parameter",
      Properties: { Type: "String", Value: { Ref: "Value" } },
    },
  },
  Outputs: { ParamName: { Value: { Ref: "Param" } } },
});

const stackDef = (value: string, tags?: Record<string, string>, props?: Partial<StackProps>) =>
  Effect.gen(function* () {
    const stack = yield* CfnStack("CfnTestStack", {
      templateBody: template,
      parameters: { Value: value },
      tags,
      ...props,
    });
    return { stack };
  });

// Every update is allowed but one that touches the template's one resource.
const protectParam = JSON.stringify({
  Statement: [
    { Effect: "Allow", Action: "Update:*", Principal: "*", Resource: "*" },
    { Effect: "Deny", Action: "Update:*", Principal: "*", Resource: "LogicalResourceId/Param" },
  ],
});

test.provider(
  "create, no-op, update, delete a CloudFormation stack",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Create.
      const { stack: created } = yield* stack.deploy(stackDef("v1"));
      expect(created.stackStatus).toBe("CREATE_COMPLETE");
      expect(created.stackId).toMatch(/^arn:aws:cloudformation:/);
      expect(created.outputs.ParamName).toBeDefined();

      // Verify out-of-band.
      const described = yield* CloudFormation.describeStacks({
        StackName: created.stackId,
      });
      const live = described.Stacks?.[0];
      expect(live?.StackStatus).toBe("CREATE_COMPLETE");
      expect(live?.Tags?.some((t) => t.Key === "alchemy::id" && t.Value === "CfnTestStack")).toBe(
        true,
      );

      // No-op update (same template + params) — must not error.
      const { stack: noop } = yield* stack.deploy(stackDef("v1"));
      expect(noop.stackStatus).toBe("CREATE_COMPLETE");
      expect(noop.stackId).toBe(created.stackId);

      // Update the template parameter — stack id is stable, status becomes
      // UPDATE_COMPLETE.
      const { stack: updated } = yield* stack.deploy(stackDef("v2", { env: "prod" }));
      expect(updated.stackId).toBe(created.stackId);
      expect(updated.stackStatus).toBe("UPDATE_COMPLETE");

      const reDescribed = yield* CloudFormation.describeStacks({
        StackName: created.stackId,
      });
      expect(reDescribed.Stacks?.[0]?.StackStatus).toBe("UPDATE_COMPLETE");
      expect(
        reDescribed.Stacks?.[0]?.Tags?.some((t) => t.Key === "env" && t.Value === "prod"),
      ).toBe(true);

      // Delete + wait gone.
      yield* stack.destroy();
      yield* assertDeleted(created.stackName);
    }).pipe(logLevel),
  {
    tags: ["provider:aws", "provider:aws:cloudformation", "live"],
    timeout: 300_000,
  },
);

test.provider(
  "list enumerates the deployed stack",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const { stack: created } = yield* stack.deploy(stackDef("v1"));

      const provider = yield* Provider.findProvider(CfnStack);
      const all = yield* provider.list();
      expect(all.some((x) => x.stackId === created.stackId)).toBe(true);

      yield* stack.destroy();
      yield* assertDeleted(created.stackName);
    }).pipe(logLevel),
  {
    tags: ["provider:aws", "provider:aws:cloudformation", "live"],
    timeout: 300_000,
  },
);

test.provider(
  "a stack policy that arrives with an update holds that update",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // Created with no policy, so every update is allowed.
      const { stack: created } = yield* stack.deploy(stackDef("v1"));

      // The policy arrives in the same deploy as a change to the resource it
      // protects: CloudFormation refuses the change and rolls back.
      yield* stack
        .deploy(stackDef("v2", undefined, { stackPolicyBody: protectParam }))
        .pipe(Effect.flip);

      const held = yield* CloudFormation.describeStacks({ StackName: created.stackId });
      expect(held.Stacks?.[0]?.StackStatus).toBe("UPDATE_ROLLBACK_COMPLETE");
      expect(held.Stacks?.[0]?.Parameters?.find((p) => p.ParameterKey === "Value")).toMatchObject({
        ParameterValue: "v1",
      });

      // The policy stands on the stack once set.
      const policy = yield* CloudFormation.getStackPolicy({ StackName: created.stackId });
      expect(JSON.parse(policy.StackPolicyBody ?? "{}")).toEqual(JSON.parse(protectParam));

      yield* stack.destroy();
      yield* assertDeleted(created.stackName);
    }).pipe(logLevel),
  {
    tags: ["provider:aws", "provider:aws:cloudformation", "live"],
    timeout: 300_000,
  },
);

test.provider(
  "a stack stands in the region it names and is looked up there by name",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const ambient = yield* yield* AWS.Region;
      const region: AWS.RegionID = ambient === "us-east-1" ? "us-west-2" : "us-east-1";

      const { stack: created } = yield* stack.deploy(stackDef("v1", undefined, { region }));
      expect(created.stackId).toContain(`:cloudformation:${region}:`);

      const described = yield* CloudFormation.describeStacks({
        StackName: created.stackName,
        region,
      });
      expect(described.Stacks?.[0]?.StackId).toBe(created.stackId);

      // A second deploy declares the same stack, a no-op, and reads it back
      // by name and region.
      const { found } = yield* stack.deploy(
        Effect.gen(function* () {
          yield* stackDef("v1", undefined, { region });
          return { found: CfnStack.lookup({ stackId: created.stackName, region }).stackId };
        }),
      );
      expect(found).toBe(created.stackId);

      yield* stack.destroy();
      yield* assertDeleted(created.stackName, region);
    }).pipe(logLevel),
  {
    tags: ["provider:aws", "provider:aws:cloudformation", "live"],
    timeout: 300_000,
  },
);
