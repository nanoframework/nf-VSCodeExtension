// Licensed to the .NET Foundation under one or more agreements.
// The .NET Foundation licenses this file to you under the MIT license.

using nanoFramework.Tools.DebugBridge.Symbols;
using BreakpointDef = nanoFramework.Tools.Debugger.WireProtocol.Commands.Debugging_Execution_BreakpointDef;

namespace nanoFramework.Tools.DebugBridge.Stepping;

internal enum StepKind
{
    Over,
    In,
    Out
}

internal enum StepOutcome
{
    /// <summary>The step reached a source statement (or there is no source to step through).</summary>
    Completed,

    /// <summary>A user breakpoint was hit before the step completed.</summary>
    Breakpoint,

    /// <summary>The step is still in progress: install <see cref="SourceStepper.Definition"/> and resume.</summary>
    Continue,

    /// <summary>The stepped thread ended: resume without a step.</summary>
    ThreadExited
}

/// <summary>
/// A frame as reported by the device. The device reports the oldest frame first, so the index of a frame in the
/// list is also its depth in the CLR and the executing frame is the last one.
/// </summary>
internal readonly record struct StepFrame(uint MethodToken, uint IP);

/// <summary>
/// Turns the IL-level stepping of the CLR into source-level stepping.
/// The CLR stops when the IP leaves [m_IPStart, m_IPEnd) in the frame at m_depth, when that frame calls a method
/// (step in) or when it returns (step out). This class decides whether the place it stopped at is meaningful to the
/// user or whether the step has to go on.
/// </summary>
internal sealed class SourceStepper
{
    public const short StepBreakpointId = -1;

    private readonly uint _pid;
    private readonly StepKind _kind;
    private readonly Func<StepFrame, StatementRange?> _getStatement;
    private readonly bool _hasSource;

    private int _depth;

    // Set while running out of a method without source that was entered by a step in.
    private bool _leavingLibraryCall;

    public SourceStepper(
        uint pid,
        StepKind kind,
        IReadOnlyList<StepFrame> frames,
        Func<StepFrame, StatementRange?> getStatement)
    {
        if (frames.Count == 0)
        {
            throw new ArgumentException("Cannot step a thread without stack frames.", nameof(frames));
        }

        _pid = pid;
        _kind = kind;
        _getStatement = getStatement;

        // When stopped inside library code, step the user code that called it.
        int depth = frames.Count - 1;
        StatementRange? statement = null;
        while (depth >= 0 && (statement = getStatement(frames[depth])) == null)
        {
            depth--;
        }

        _hasSource = statement != null;
        int armDepth = kind == StepKind.Out ? frames.Count - 1 : (_hasSource ? depth : frames.Count - 1);
        Definition = Arm(kind, armDepth, statement);
    }

    /// <summary>
    /// The breakpoint that makes the device perform the current part of the step.
    /// </summary>
    public BreakpointDef Definition { get; private set; }

    /// <summary>
    /// Decide what to do after the device stopped.
    /// </summary>
    /// <param name="hits">All the breakpoints reported by the device for this stop.</param>
    /// <param name="frames">The current frames of the stepped thread, oldest first.</param>
    public StepOutcome OnStopped(IReadOnlyList<BreakpointDef> hits, IReadOnlyList<StepFrame> frames)
    {
        if (hits.Any(hit => hit.m_id > 0))
        {
            return StepOutcome.Breakpoint;
        }

        if (hits.Any(hit => hit.m_id == StepBreakpointId && (hit.m_flags & BreakpointDef.c_THREAD_TERMINATED) != 0))
        {
            return StepOutcome.ThreadExited;
        }

        if (!hits.Any(hit => hit.m_id == StepBreakpointId) || frames.Count == 0 || !_hasSource)
        {
            return StepOutcome.Completed;
        }

        int depth = frames.Count - 1;
        var statement = _getStatement(frames[depth]);

        if (statement == null)
        {
            // Entered, or returned to, code the user can't see: run until it returns.
            _leavingLibraryCall |= depth > _depth;
            return Continue(StepKind.Out, depth, null);
        }

        bool atStatementStart = statement.Value.IsStatement && frames[depth].IP == statement.Value.Start;

        if (depth < _depth)
        {
            bool resumeStatement = _leavingLibraryCall && !atStatementStart;
            _leavingLibraryCall = false;

            // Returning to the middle of a statement completes a step, unless it's the statement being stepped into.
            return resumeStatement ? Continue(_kind, depth, statement) : StepOutcome.Completed;
        }

        if (depth == _depth && _kind == StepKind.Out)
        {
            // An exception was handled by the frame being stepped out of.
            return Continue(StepKind.Out, depth, null);
        }

        // Method prologues, hidden code and jumps to the middle of a statement aren't places to stop at.
        return atStatementStart
            ? StepOutcome.Completed
            : Continue(depth > _depth ? StepKind.Over : _kind, depth, statement);
    }

    private StepOutcome Continue(StepKind kind, int depth, StatementRange? statement)
    {
        Definition = Arm(kind, depth, statement);
        return StepOutcome.Continue;
    }

    private BreakpointDef Arm(StepKind kind, int depth, StatementRange? statement)
    {
        _depth = depth;

        int flags = BreakpointDef.c_STEP_OUT | BreakpointDef.c_THREAD_TERMINATED;
        if (kind != StepKind.Out)
        {
            flags |= BreakpointDef.c_STEP_OVER;
        }
        if (kind == StepKind.In)
        {
            flags |= BreakpointDef.c_STEP_IN;
        }

        return new BreakpointDef
        {
            m_id = StepBreakpointId,
            m_flags = (ushort)flags,
            m_pid = _pid,
            m_depth = (uint)depth,
            m_IPStart = kind == StepKind.Out ? 0 : statement?.Start ?? 0,
            m_IPEnd = kind == StepKind.Out ? 0 : statement?.End ?? 0
        };
    }
}
