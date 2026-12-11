# 06 — C# binding (priority 3)

> **Historical.** This binding targeted the pre-release draft format and was removed before 1.0.0. Code in
> this language is tested through `gatekeeper test` adapters instead ([11-adapters.md](11-adapters.md)).

## Target users

.NET services (ASP.NET Core, worker services) with stateful domain logic, including
back-office and trading systems that run on Windows and Linux.

## What the binding does

The service calls the Lean-compiled state machine through P/Invoke against the C ABI in
`gk_order_lifecycle.h`. No native glue code is needed in C#.

## Packaging

- **NuGet package** `Gatekeeper.OrderLifecycle` per spec, with native libraries under
  `runtimes/<rid>/native/` for linux-x64, linux-arm64, osx-arm64, osx-x64 and win-x64. The
  .NET runtime selects the right one automatically.
- **Generator** `dotnet gatekeeper generate` writes the typed API and the `DllImport`
  declarations.
- **MSBuild integration** `GatekeeperSpec` items regenerate sources at build time. Generated
  files go to `obj/gatekeeper/`.

## Generated code

```csharp
// generated — do not edit
public enum OrderStatus { Draft, New, Accepted, PartiallyFilled, Filled, Cancelled, Rejected }
public enum OrderEvent  { Submit, Accept, Fill, Cancel, Reject }
public readonly record struct OrderState(OrderStatus Status, long FilledQty, long OrderQty);
public abstract record OrderResult
{
    public sealed record Applied(OrderState Next) : OrderResult;
    public sealed record Rejected : OrderResult;
}

public static class OrderLifecycle
{
    public static OrderResult Apply(OrderState s, OrderEvent e, long qty) { ... }
}
```

## Type mapping

| Spec type | ABI       | C#        |
|-----------|-----------|-----------|
| int       | `uint64_t` | `long`    |
| bool      | `uint8_t` | `bool`    |
| enum      | `uint8_t` | `enum`    |

The `DllImport` declarations pass the ABI struct as a blittable `[StructLayout(Sequential)]`
type, so no marshalling code runs on each call.

## Trace harness

An xUnit `[Theory]` with `[MemberData]` over the trace directory. Each trace is a separate
test case in Test Explorer, and a failing step reports its number, event, expected state
and actual state.

## Configuration

```xml
<ItemGroup>
  <PackageReference Include="Gatekeeper.OrderLifecycle" Version="0.1.0" />
</ItemGroup>
```

## Milestones

- C0 (spike): call a one-function Lean library through P/Invoke on Linux and Windows.
- C1: Generator for the typed API and `DllImport` declarations.
- C2: xUnit trace harness with per-trace test cases.
- C3: Conformance suite on .NET 8 and 9, with native builds for all five runtime IDs.
- C4: `dotnet gatekeeper verify` for CI and sample in `examples/csharp-orders`.
- C5: Review of Windows-specific loading and path handling.

## Definition of done

- A service uses the generated `OrderLifecycle.Apply` in place of its transition code and
  passes the trace harness.
- Changing a transition without regenerating and re-proving fails the build.
