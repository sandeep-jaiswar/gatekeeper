# 06 — C# adapter (priority 3)

## Target users

.NET services (ASP.NET Core, worker services) with stateful domain logic, especially
teams in banking and trading back offices that run .NET on Windows and Linux.

## Packaging

- **NuGet package** `SpecGate.XUnit`, with an MSBuild integration that runs generation
  at build time.
- **dotnet tool** `spec-gate` as the CLI entry point for CI, so teams need no Node or
  Java on the build agent. Open question O2 covers whether the core is published as a
  dotnet tool, a native binary, or both.

MSBuild target:
- `SpecGateGenerate` runs before `CoreCompile` and writes generated sources to
  `obj/spec-gate/`.
- Generated files are excluded from source control by default.

## Generated code

```csharp
// generated — do not edit
public enum OrderLifecycleEvent { Submit, Accept, Fill, Cancel, Reject }
public enum ApplyResult { Applied, Rejected }

public interface IOrderLifecycleDriver
{
    void Reset();
    ApplyResult Apply(OrderLifecycleEvent @event, IReadOnlyDictionary<string, object> parameters);
    IReadOnlyDictionary<string, object> Snapshot();
}
```

The team implements `OrderLifecycleDriver : IOrderLifecycleDriver` against the real
service. The harness is an xUnit `[Theory]` with `[MemberData]` over trace files, so each
trace is a separate test case in Test Explorer.

## Type mapping

`int` → `long`, `bool` → `bool`, `string` → `string`, enum → C# `enum`. Parameters are
passed as boxed values; the harness converts them using the type table, so drivers can
use strongly typed internals.

## Configuration

```xml
<ItemGroup>
  <PackageReference Include="SpecGate.XUnit" Version="0.1.0" />
  <SpecGateSpec Include="../spec/order-lifecycle.yaml"
                Driver="MyService.Spec.OrderLifecycleDriver" />
</ItemGroup>
```

## Milestones

- C1: MSBuild generation target and type mapping.
- C2: xUnit harness with per-trace test cases and step-level failure messages.
- C3: Passes the conformance suite on .NET 8 and .NET 9.
- C4: `dotnet spec-gate verify` CLI path for CI, and a sample in `examples/csharp-orders`.
- C5: Review of Windows-specific path and line-ending handling in trace files.

## Definition of done

- A team adds the NuGet package and one `SpecGateSpec` item, writes one driver class, and
  sees each trace as a named test in Test Explorer.
- The conformance suite passes on the reference implementation and fails on the broken
  one, with the expected report.
