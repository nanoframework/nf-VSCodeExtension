// Licensed to the .NET Foundation under one or more agreements.
// The .NET Foundation licenses this file to you under the MIT license.

using System.Collections.Concurrent;
using System.Text.Json;
using System.Xml.Serialization;

namespace nanoFramework.Tools.DebugBridge.Symbols;

/// <summary>
/// Interface for PDB readers (both Portable and Windows PDB formats)
/// </summary>
public interface IPdbReader : IDisposable
{
    List<PdbSequencePoint>? GetSequencePoints(int methodToken);
    PdbSequencePoint? FindSequencePoint(int methodToken, int ilOffset);
    
    /// <summary>
    /// Get local variable names for a method
    /// </summary>
    /// <param name="methodToken">Method metadata token (CLR token 0x06XXXXXX)</param>
    /// <returns>Array of local variable names indexed by slot, or null if not available</returns>
    string[]? GetLocalVariableNames(int methodToken);
}

/// <summary>
/// Resolves source file locations to IL offsets and vice versa using .pdbx files.
/// The .pdbx format is an XML-based symbol file generated during nanoFramework compilation
/// that contains IL mappings between CLR and nanoFramework offsets.
/// </summary>
public class SymbolResolver : IDisposable
{
    private readonly ConcurrentDictionary<string, PdbxFile> _loadedSymbols = new();
    private readonly ConcurrentDictionary<string, IPdbReader> _loadedPdbs = new();
    private readonly ConcurrentDictionary<string, List<SequencePoint>> _sequencePointCache = new();
    private readonly ConcurrentDictionary<string, string[]?> _localVariableNamesCache = new();
    private readonly ConcurrentDictionary<string, bool> _sourceAvailability = new();
    private string? _mainAssemblyName;
    private bool _disposed;

    /// <summary>
    /// Set the main assembly name for entry point resolution.
    /// When set, GetEntryPointLocation will prioritize this assembly.
    /// </summary>
    /// <param name="assemblyName">The assembly name (e.g., "Meteostanice.dll" or "Meteostanice.pe")</param>
    public void SetMainAssembly(string? assemblyName)
    {
        if (string.IsNullOrEmpty(assemblyName))
        {
            _mainAssemblyName = null;
            return;
        }
        
        // Normalize: remove extension and store base name
        _mainAssemblyName = Path.GetFileNameWithoutExtension(assemblyName);
        Console.Error.WriteLine($"[DebugBridge] Main assembly set to: {_mainAssemblyName}");
    }

    /// <summary>
    /// Load symbols from a .pdbx file
    /// </summary>
    /// <param name="pdbxPath">Path to the .pdbx file</param>
    /// <returns>True if symbols were loaded successfully</returns>
    public bool LoadSymbols(string pdbxPath)
    {
        if (string.IsNullOrEmpty(pdbxPath) || !File.Exists(pdbxPath))
        {
            return false;
        }

        try
        {
            var content = File.ReadAllText(pdbxPath);
            var pdbxFile = DeserializePdbx(content);

            if (pdbxFile?.Assembly != null)
            {
                // Initialize cross-references
                pdbxFile.Initialize();
                var assemblyKey = pdbxFile.Assembly.FileName ?? pdbxPath;
                _loadedSymbols[assemblyKey] = pdbxFile;
                
                // Try to load the corresponding PDB file (Portable or Windows)
                var pdbReader = LoadPdb(pdbxPath);
                if (pdbReader != null)
                {
                    _loadedPdbs[assemblyKey] = pdbReader;
                    Console.Error.WriteLine($"[DebugBridge] Loaded PDB for {assemblyKey}");
                }
                else
                {
                    Console.Error.WriteLine($"[DebugBridge] No PDB loaded for {assemblyKey} - source locations will not be available");
                }
                
                // Build sequence point cache for this assembly
                BuildSequencePointCache(pdbxFile, pdbReader);
                
                return true;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Failed to load symbols from {pdbxPath}: {ex.Message}");
        }

        return false;
    }

    internal static PdbxFile? DeserializePdbx(string content)
    {
        if (!content.TrimStart().StartsWith('{'))
        {
            var serializer = new XmlSerializer(typeof(PdbxFile));
            using var reader = new StringReader(content);
            return (PdbxFile?)serializer.Deserialize(reader);
        }

        using var document = JsonDocument.Parse(content);
        if (!document.RootElement.TryGetProperty("Assembly", out var assemblyElement))
        {
            return null;
        }

        var assembly = new PdbxAssembly
        {
            FileName = GetString(assemblyElement, "FileName"),
            Token = GetToken(assemblyElement),
            Version = ParseVersion(GetString(assemblyElement, "Version")),
            Classes = GetArray(assemblyElement, "Classes")
                .Select(classElement => new PdbxClass
                {
                    Name = GetString(classElement, "Name"),
                    Token = GetToken(classElement),
                    Fields = GetArray(classElement, "Fields")
                        .Select(fieldElement => new PdbxField
                        {
                            Name = GetString(fieldElement, "Name"),
                            Token = GetToken(fieldElement)
                        }).ToArray(),
                    Methods = GetArray(classElement, "Methods")
                        .Select(methodElement => new PdbxMethod
                        {
                            Name = GetString(methodElement, "Name"),
                            Token = GetToken(methodElement),
                            HasByteCode = !methodElement.TryGetProperty("HasByteCode", out var hasByteCode) || hasByteCode.GetBoolean(),
                            ILMap = GetArray(methodElement, "ILMap")
                                .Select(ilElement =>
                                {
                                    var token = GetToken(ilElement);
                                    return new PdbxIL { CLR = token?.CLR ?? 0, NanoCLR = token?.NanoCLR ?? 0 };
                                }).ToArray()
                        }).ToArray()
                }).ToArray()
        };

        return new PdbxFile { Assembly = assembly };
    }

    private static IEnumerable<JsonElement> GetArray(JsonElement element, string propertyName)
        => element.TryGetProperty(propertyName, out var value) && value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray()
            : [];

    private static string? GetString(JsonElement element, string propertyName)
        => element.TryGetProperty(propertyName, out var value) ? value.GetString() : null;

    private static PdbxToken? GetToken(JsonElement element)
    {
        if (!element.TryGetProperty("Token", out var token))
        {
            return null;
        }
        return new PdbxToken
        {
            CLR = ParseHex(GetString(token, "CLR")),
            NanoCLR = ParseHex(GetString(token, "NanoCLR"))
        };
    }

    private static uint ParseHex(string? value)
        => uint.TryParse(value, System.Globalization.NumberStyles.HexNumber, null, out var result) ? result : 0;

    private static PdbxVersion? ParseVersion(string? value)
    {
        if (!Version.TryParse(value, out var version))
        {
            return null;
        }
        return new PdbxVersion
        {
            Major = version.Major,
            Minor = version.Minor,
            Build = version.Build,
            Revision = version.Revision
        };
    }

    /// <summary>
    /// Try to load a PDB file for a given pdbx file (supports both Portable and Windows PDB formats)
    /// </summary>
    private IPdbReader? LoadPdb(string pdbxPath)
    {
        // Try common PDB locations relative to pdbx file
        var directory = Path.GetDirectoryName(pdbxPath) ?? "";
        var baseName = Path.GetFileNameWithoutExtension(pdbxPath);
        
        // Try: same directory, with .pdb extension
        var pdbPath = Path.Combine(directory, baseName + ".pdb");
        
        if (File.Exists(pdbPath))
        {
            // Check if it's a Portable PDB or Windows PDB
            if (PortablePdbReader.IsPortablePdb(pdbPath))
            {
                Console.Error.WriteLine($"[DebugBridge] Loading Portable PDB: {pdbPath}");
                var portableReader = new PortablePdbReader();
                if (portableReader.Load(pdbPath))
                {
                    return portableReader;
                }
                portableReader.Dispose();
            }
            else
            {
                // It's a Windows PDB - try to load with WindowsPdbReader (using Mono.Cecil)
                Console.Error.WriteLine($"[DebugBridge] Loading Windows PDB with Mono.Cecil: {pdbPath}");
                var windowsReader = new WindowsPdbReader();
                
                // Find the PE file
                var pePath = Path.Combine(directory, baseName + ".exe");
                if (!File.Exists(pePath))
                {
                    pePath = Path.Combine(directory, baseName + ".dll");
                }
                
                if (windowsReader.Load(pdbPath, pePath))
                {
                    Console.Error.WriteLine($"[DebugBridge] Loaded {windowsReader.MethodSequencePoints.Count} methods with sequence points from {pdbPath}");
                    foreach (var doc in windowsReader.Documents)
                    {
                        Console.Error.WriteLine($"[DebugBridge]   Source document: {doc.Name}");
                    }
                    return windowsReader;
                }
                windowsReader.Dispose();
            }
        }

        // Try: PE file with embedded PDB
        var portableEmbeddedReader = new PortablePdbReader();
        
        var dllPath = Path.Combine(directory, baseName + ".dll");
        if (File.Exists(dllPath) && portableEmbeddedReader.LoadFromEmbeddedPdb(dllPath))
        {
            Console.Error.WriteLine($"[DebugBridge] Loaded embedded PDB from: {dllPath}");
            return portableEmbeddedReader;
        }

        var exePath = Path.Combine(directory, baseName + ".exe");
        if (File.Exists(exePath) && portableEmbeddedReader.LoadFromEmbeddedPdb(exePath))
        {
            Console.Error.WriteLine($"[DebugBridge] Loaded embedded PDB from: {exePath}");
            return portableEmbeddedReader;
        }

        portableEmbeddedReader.Dispose();
        return null;
    }

    /// <summary>
    /// Load symbols from multiple .pdbx files in a directory
    /// </summary>
    /// <param name="directory">Directory containing .pdbx files</param>
    /// <param name="recursive">Whether to search recursively</param>
    /// <returns>Number of symbol files loaded</returns>
    public int LoadSymbolsFromDirectory(string directory, bool recursive = true)
    {
        if (string.IsNullOrEmpty(directory) || !Directory.Exists(directory))
        {
            return 0;
        }

        int count = 0;
        var searchOption = recursive ? SearchOption.AllDirectories : SearchOption.TopDirectoryOnly;
        
        foreach (var pdbxFile in Directory.EnumerateFiles(directory, "*.pdbx", searchOption))
        {
            if (LoadSymbols(pdbxFile))
            {
                count++;
            }
        }

        return count;
    }

    /// <summary>
    /// Get the IL offset for a source location (for setting breakpoints)
    /// </summary>
    /// <param name="sourceFile">Source file path</param>
    /// <param name="line">Line number (1-based)</param>
    /// <returns>Breakpoint location info, or null if not found</returns>
    public BreakpointLocation? GetBreakpointLocation(string sourceFile, int line)
    {
        var normalizedPath = NormalizeSourcePath(sourceFile);
        
        // Collect all sequence points for this file from all methods
        var candidatePoints = new List<SequencePoint>();
        
        foreach (var kvp in _sequencePointCache)
        {
            foreach (var sp in kvp.Value)
            {
                if (sp.SourceFile != null && NormalizeSourcePath(sp.SourceFile) == normalizedPath)
                {
                    candidatePoints.Add(sp);
                }
            }
        }
        
        if (candidatePoints.Count == 0)
        {
            Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: No sequence points found for {sourceFile}");
            return null;
        }
        
        // Sort by start line to find the best match. A line can hold several statements: use the first to execute.
        candidatePoints = candidatePoints
            .OrderBy(sp => sp.StartLine)
            .ThenBy(sp => sp.StartColumn)
            .ThenBy(sp => sp.ILOffsetNanoCLR)
            .ToList();
        
        Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: Looking for line {line}, have {candidatePoints.Count} sequence points");
        Console.Error.WriteLine($"[DebugBridge] Sequence points: {string.Join(", ", candidatePoints.Select(sp => $"L{sp.StartLine}-{sp.EndLine}(IL={sp.ILOffsetNanoCLR})"))}");
        
        // First, try to find exact match on StartLine
        var exactMatch = candidatePoints.FirstOrDefault(sp => sp.StartLine == line);
        if (exactMatch != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: Exact match for line {line} -> IL offset {exactMatch.ILOffsetNanoCLR}");
            return new BreakpointLocation
            {
                AssemblyName = exactMatch.AssemblyName,
                MethodToken = exactMatch.MethodToken,
                ILOffset = exactMatch.ILOffsetNanoCLR,
                SourceFile = sourceFile,
                Line = exactMatch.StartLine,
                Verified = true
            };
        }
        
        // Second, check if the line falls within any sequence point's range
        var containingMatch = candidatePoints.FirstOrDefault(sp => sp.StartLine <= line && line <= sp.EndLine);
        if (containingMatch != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: Line {line} is within range {containingMatch.StartLine}-{containingMatch.EndLine} -> IL offset {containingMatch.ILOffsetNanoCLR}");
            return new BreakpointLocation
            {
                AssemblyName = containingMatch.AssemblyName,
                MethodToken = containingMatch.MethodToken,
                ILOffset = containingMatch.ILOffsetNanoCLR,
                SourceFile = sourceFile,
                Line = containingMatch.StartLine,
                Verified = true
            };
        }
        
        // Third, find the NEXT sequence point AFTER the requested line (standard debugger behavior)
        // When you set a breakpoint on a non-code line, it moves to the next code line
        var nextMatch = candidatePoints.FirstOrDefault(sp => sp.StartLine > line);
        if (nextMatch != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: Moving breakpoint from line {line} to next code line {nextMatch.StartLine} -> IL offset {nextMatch.ILOffsetNanoCLR}");
            return new BreakpointLocation
            {
                AssemblyName = nextMatch.AssemblyName,
                MethodToken = nextMatch.MethodToken,
                ILOffset = nextMatch.ILOffsetNanoCLR,
                SourceFile = sourceFile,
                Line = nextMatch.StartLine, // Report the actual line where breakpoint will hit
                Verified = true
            };
        }
        
        // No suitable sequence point found
        Console.Error.WriteLine($"[DebugBridge] GetBreakpointLocation: No suitable sequence point found for line {line}");
        return null;
    }

    internal static string NormalizeSourcePath(string sourceFile)
    {
        var normalized = sourceFile.Replace('\\', '/');
        if (normalized.StartsWith("/mnt/", StringComparison.OrdinalIgnoreCase) &&
            normalized.Length > 7 && normalized[6] == '/')
        {
            normalized = $"{normalized[5]}:{normalized[6..]}";
        }
        return normalized.TrimEnd('/').ToLowerInvariant();
    }

    /// <summary>
    /// Get the entry point location (first executable line in the user assembly)
    /// This is typically the first sequence point in the Main method or the first loaded assembly.
    /// If a main assembly is set via SetMainAssembly(), it will be prioritized.
    /// Priority: 1) Main method in main assembly, 2) Main method in any user assembly, 3) First sequence point in main assembly
    /// </summary>
    /// <returns>The entry point location, or null if not found</returns>
    public BreakpointLocation? GetEntryPointLocation()
    {
        // Find the first sequence point across all loaded symbols
        // Prefer user assemblies (not mscorlib, System.*, nanoFramework.*)
        // Priority: Main method in main assembly > Main method in any assembly > first sequence point in main assembly
        SequencePoint? mainMethodInMainAssembly = null;
        SequencePoint? mainMethodInAnyAssembly = null;
        SequencePoint? firstPointInMainAssembly = null;
        SequencePoint? fallbackEntryPoint = null;
        
        // Debug: count Main methods found
        int mainMethodsFound = 0;
        
        foreach (var kvp in _sequencePointCache)
        {
            // Key format is "assemblyName::methodToken" - split on "::" not ":"
            var keyParts = kvp.Key.Split(new[] { "::" }, StringSplitOptions.None);
            var assemblyName = keyParts[0];
            
            // Skip system assemblies
            if (assemblyName.StartsWith("mscorlib", StringComparison.OrdinalIgnoreCase) ||
                assemblyName.StartsWith("System.", StringComparison.OrdinalIgnoreCase) ||
                assemblyName.StartsWith("nanoFramework.", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            
            // Check if this is the main assembly
            bool isMainAssembly = false;
            if (!string.IsNullOrEmpty(_mainAssemblyName))
            {
                var assemblyBaseName = Path.GetFileNameWithoutExtension(assemblyName);
                isMainAssembly = string.Equals(assemblyBaseName, _mainAssemblyName, StringComparison.OrdinalIgnoreCase);
            }
            
            foreach (var sp in kvp.Value)
            {
                // Skip hidden/generated sequence points
                if (sp.StartLine <= 0 || sp.SourceFile == null)
                    continue;
                
                // Check if this is a Main method (entry point)
                // Also check for Program.cs as fallback since Main is typically there
                bool isMainMethod = string.Equals(sp.MethodName, "Main", StringComparison.OrdinalIgnoreCase);
                bool isProgramCs = sp.SourceFile != null && 
                    Path.GetFileName(sp.SourceFile).Equals("Program.cs", StringComparison.OrdinalIgnoreCase);
                
                if (isMainMethod)
                {
                    mainMethodsFound++;
                    Console.Error.WriteLine($"[DebugBridge] Found Main method: assembly={assemblyName}, isMainAssembly={isMainAssembly}, IL={sp.ILOffsetNanoCLR}, source={sp.SourceFile}:{sp.StartLine}");
                }
                
                // For entry point: prioritize Main method, then Program.cs in main assembly
                if (isMainMethod && isMainAssembly)
                {
                    // Highest priority: Main method in main assembly - take the first IL offset (entry point)
                    if (mainMethodInMainAssembly == null || sp.ILOffsetNanoCLR < mainMethodInMainAssembly.ILOffsetNanoCLR)
                    {
                        mainMethodInMainAssembly = sp;
                    }
                }
                else if (isMainMethod)
                {
                    // Second priority: Main method in any user assembly
                    if (mainMethodInAnyAssembly == null || sp.ILOffsetNanoCLR < mainMethodInAnyAssembly.ILOffsetNanoCLR)
                    {
                        mainMethodInAnyAssembly = sp;
                    }
                }
                else if (isMainAssembly && isProgramCs)
                {
                    // Third priority: Program.cs in main assembly (likely contains Main)
                    // Use lowest IL offset to get the actual entry point
                    if (firstPointInMainAssembly == null || sp.ILOffsetNanoCLR < firstPointInMainAssembly.ILOffsetNanoCLR)
                    {
                        firstPointInMainAssembly = sp;
                    }
                }
                else if (isMainAssembly)
                {
                    // Fourth priority: Any file in main assembly (by lowest IL offset)
                    if (fallbackEntryPoint == null || sp.ILOffsetNanoCLR < fallbackEntryPoint.ILOffsetNanoCLR)
                    {
                        fallbackEntryPoint = sp;
                    }
                }
            }
        }
        
        // Select entry point by priority
        var selectedEntryPoint = mainMethodInMainAssembly ?? mainMethodInAnyAssembly ?? firstPointInMainAssembly ?? fallbackEntryPoint;
        
        if (selectedEntryPoint == null)
        {
            Console.Error.WriteLine("[DebugBridge] GetEntryPointLocation: No entry point found");
            return null;
        }
        
        // Log what we selected
        if (mainMethodInMainAssembly != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetEntryPointLocation: Using Main method in main assembly");
        }
        else if (mainMethodInAnyAssembly != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetEntryPointLocation: Using Main method (not in main assembly)");
        }
        else if (firstPointInMainAssembly != null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetEntryPointLocation: Using Program.cs in main assembly (Main method not found by name)");
        }
        else
        {
            Console.Error.WriteLine($"[DebugBridge] GetEntryPointLocation: Using fallback entry point from main assembly");
        }
        
        Console.Error.WriteLine($"[DebugBridge] GetEntryPointLocation: Found entry at {Path.GetFileName(selectedEntryPoint.SourceFile ?? "unknown")}:{selectedEntryPoint.StartLine}, " +
                               $"assembly={selectedEntryPoint.AssemblyName}, method={selectedEntryPoint.MethodName}, token=0x{selectedEntryPoint.MethodToken:X8}, IL={selectedEntryPoint.ILOffsetNanoCLR}");
        
        return new BreakpointLocation
        {
            AssemblyName = selectedEntryPoint.AssemblyName,
            MethodToken = selectedEntryPoint.MethodToken,
            ILOffset = selectedEntryPoint.ILOffsetNanoCLR,
            SourceFile = selectedEntryPoint.SourceFile,
            Line = selectedEntryPoint.StartLine,
            Verified = true
        };
    }

    /// <summary>
    /// Get source location from an IL offset (for stack traces)
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="methodToken">Method token (nanoFramework token)</param>
    /// <param name="ilOffset">IL offset</param>
    /// <returns>Source location info, or null if not found</returns>
    public SourceLocation? GetSourceLocation(string assemblyName, uint methodToken, uint ilOffset)
    {
        var sequencePoints = FindSequencePoints(assemblyName, methodToken);
        if (sequencePoints != null)
        {
            // Code before the first statement (e.g. a hidden prologue) is shown at the first statement
            var bestMatch = sequencePoints.LastOrDefault(sp => sp.ILOffsetNanoCLR <= ilOffset) ?? sequencePoints[0];

            if (bestMatch.SourceFile != null)
            {
                return new SourceLocation
                {
                    SourceFile = bestMatch.SourceFile,
                    Line = bestMatch.StartLine,
                    Column = bestMatch.StartColumn,
                    EndLine = bestMatch.EndLine,
                    EndColumn = bestMatch.EndColumn
                };
            }
        }

        return null;
    }

    /// <summary>
    /// Get method information by token
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="methodToken">Device method token in format (assembly_index << 16) | method_row</param>
    /// <returns>Method info or null if not found</returns>
    public MethodInfo? GetMethodInfo(string assemblyName, uint methodToken)
    {
        // Convert device token to pdbx token format
        uint methodRow = methodToken & 0xFFFF;
        uint pdbxToken = 0x06000000 | methodRow;
        
        // Try to find the assembly with various name formats
        PdbxFile? pdbxFile = null;
        string? resolvedName = null;
        
        // Try exact name first
        if (_loadedSymbols.TryGetValue(assemblyName, out pdbxFile))
        {
            resolvedName = assemblyName;
        }
        // Try with .exe extension
        else if (_loadedSymbols.TryGetValue(assemblyName + ".exe", out pdbxFile))
        {
            resolvedName = assemblyName + ".exe";
        }
        // Try with .dll extension
        else if (_loadedSymbols.TryGetValue(assemblyName + ".dll", out pdbxFile))
        {
            resolvedName = assemblyName + ".dll";
        }
        // Try without extension
        else
        {
            var nameWithoutExt = Path.GetFileNameWithoutExtension(assemblyName);
            if (_loadedSymbols.TryGetValue(nameWithoutExt, out pdbxFile))
            {
                resolvedName = nameWithoutExt;
            }
        }
        
        if (pdbxFile != null && resolvedName != null)
        {
            foreach (var cls in pdbxFile.Assembly?.Classes ?? Array.Empty<PdbxClass>())
            {
                foreach (var method in cls.Methods ?? Array.Empty<PdbxMethod>())
                {
                    if (method.Token?.NanoCLR == pdbxToken)
                    {
                        return new MethodInfo
                        {
                            Name = method.Name ?? "unknown",
                            ClassName = cls.Name ?? "unknown",
                            AssemblyName = resolvedName,
                            Token = methodToken,
                            HasSymbols = method.ILMap != null && method.ILMap.Length > 0
                        };
                    }
                }
            }
        }

        return null;
    }

    /// <summary>
    /// Get local variable names for a method
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="deviceMethodToken">Device method token (format: assembly_index << 16 | method_row)</param>
    /// <returns>Array of local variable names indexed by slot, or null if not available</returns>
    public string[]? GetLocalVariableNames(string assemblyName, uint deviceMethodToken)
    {
        // Build cache key
        string cacheKey = $"{assemblyName}::{deviceMethodToken:X8}";
        
        // Check cache first
        if (_localVariableNamesCache.TryGetValue(cacheKey, out var cachedNames))
        {
            return cachedNames;
        }
        
        // Try various name formats
        IPdbReader? pdbReader = null;
        
        if (_loadedPdbs.TryGetValue(assemblyName, out pdbReader))
        {
            // Found with exact name
        }
        else if (_loadedPdbs.TryGetValue(assemblyName + ".exe", out pdbReader))
        {
            // Found with .exe extension
        }
        else if (_loadedPdbs.TryGetValue(assemblyName + ".dll", out pdbReader))
        {
            // Found with .dll extension
        }
        else
        {
            var nameWithoutExt = Path.GetFileNameWithoutExtension(assemblyName);
            _loadedPdbs.TryGetValue(nameWithoutExt, out pdbReader);
        }
        
        string[]? result = null;
        var clrToken = GetClrMethodToken(assemblyName, deviceMethodToken);
        if (pdbReader != null && clrToken != null)
        {
            result = pdbReader.GetLocalVariableNames((int)clrToken.Value);
        }
        
        // Cache the result (even if null, to avoid repeated lookups)
        _localVariableNamesCache[cacheKey] = result;
        
        return result;
    }

    /// <summary>
    /// Get the CLR metadata token of a method. The rows of the nanoFramework tables don't match the CLR ones.
    /// </summary>
    private uint? GetClrMethodToken(string assemblyName, uint deviceMethodToken)
    {
        uint pdbxToken = 0x06000000 | (deviceMethodToken & 0xFFFF);

        foreach (var name in new[] { assemblyName, assemblyName + ".exe", assemblyName + ".dll", Path.GetFileNameWithoutExtension(assemblyName) })
        {
            if (_loadedSymbols.TryGetValue(name, out var pdbxFile))
            {
                return pdbxFile.Assembly?.Classes?
                    .SelectMany(cls => cls.Methods ?? [])
                    .FirstOrDefault(method => method.Token?.NanoCLR == pdbxToken)?.Token?.CLR;
            }
        }

        return null;
    }

    /// <summary>
    /// Get the IL range of the statement at the given position.
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="methodToken">Device method token in format (assembly_index << 16) | method_row</param>
    /// <param name="ilOffset">nanoFramework IL offset</param>
    /// <returns>The range in nanoFramework IL offsets, or null if there is no source for the method</returns>
    internal StatementRange? GetStatementRange(string assemblyName, uint methodToken, uint ilOffset)
    {
        var sequencePoints = FindSequencePoints(assemblyName, methodToken);
        if (sequencePoints == null)
        {
            return null;
        }

        int index = sequencePoints.FindLastIndex(sp => sp.ILOffsetNanoCLR <= ilOffset);
        uint start = index < 0 ? 0 : sequencePoints[index].ILOffsetNanoCLR;
        uint end = index + 1 < sequencePoints.Count ? sequencePoints[index + 1].ILOffsetNanoCLR : uint.MaxValue;

        return new StatementRange(start, end, IsStatement: index >= 0);
    }

    /// <summary>
    /// Find the sequence points, sorted by nanoFramework IL offset, of a method with source information.
    /// </summary>
    private List<SequencePoint>? FindSequencePoints(string assemblyName, uint methodToken)
    {
        // The device token is (assembly_index << 16) | method_row, the pdbx one is (MethodDef table << 24) | method_row
        uint pdbxToken = 0x06000000 | (methodToken & 0xFFFF);

        foreach (var name in new[] { assemblyName, assemblyName + ".exe", assemblyName + ".dll", Path.GetFileNameWithoutExtension(assemblyName) })
        {
            if (_sequencePointCache.TryGetValue($"{name}::{pdbxToken:X8}", out var sequencePoints))
            {
                return sequencePoints;
            }
        }

        return null;
    }

    /// <summary>
    /// Find a field by name in the class containing the specified method.
    /// This is used to look up static fields when evaluating expressions.
    /// NOTE: The pdbx file does NOT contain field names, only tokens.
    /// This method returns the type token so the caller can query the device for fields.
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="methodToken">Device method token to identify the class context</param>
    /// <param name="fieldName">Name of the field to find (not used - pdbx doesn't have names)</param>
    /// <returns>Type token and assembly info for querying fields, or null if not found</returns>
    public (uint TypeToken, string AssemblyName)? GetClassForMethod(
        string assemblyName, uint methodToken)
    {
        // Convert device token to pdbx token format
        uint methodRow = methodToken & 0xFFFF;
        uint pdbxToken = 0x06000000 | methodRow;
        
        Console.Error.WriteLine($"[DebugBridge] GetClassForMethod: Looking for method 0x{pdbxToken:X8} (from device token 0x{methodToken:X8})");
        
        // Try to find the assembly with various name formats
        PdbxFile? pdbxFile = null;
        string? resolvedName = null;
        
        if (_loadedSymbols.TryGetValue(assemblyName, out pdbxFile))
        {
            resolvedName = assemblyName;
        }
        else if (_loadedSymbols.TryGetValue(assemblyName + ".exe", out pdbxFile))
        {
            resolvedName = assemblyName + ".exe";
        }
        else if (_loadedSymbols.TryGetValue(assemblyName + ".dll", out pdbxFile))
        {
            resolvedName = assemblyName + ".dll";
        }
        else
        {
            var nameWithoutExt = Path.GetFileNameWithoutExtension(assemblyName);
            if (_loadedSymbols.TryGetValue(nameWithoutExt, out pdbxFile))
            {
                resolvedName = nameWithoutExt;
            }
        }
        
        if (pdbxFile?.Assembly?.Classes == null || resolvedName == null)
        {
            Console.Error.WriteLine($"[DebugBridge] GetClassForMethod: Could not find pdbx for assembly '{assemblyName}'");
            return null;
        }
        
        // Find the class containing this method
        foreach (var cls in pdbxFile.Assembly.Classes)
        {
            foreach (var method in cls.Methods ?? Array.Empty<PdbxMethod>())
            {
                if (method.Token?.NanoCLR == pdbxToken)
                {
                    if (cls.Token?.NanoCLR != null)
                    {
                        Console.Error.WriteLine($"[DebugBridge] GetClassForMethod: Found class with type token 0x{cls.Token.NanoCLR:X8}");
                        return (cls.Token.NanoCLR, resolvedName);
                    }
                }
            }
        }
        
        Console.Error.WriteLine($"[DebugBridge] GetClassForMethod: Could not find class for method 0x{pdbxToken:X8}");
        return null;
    }

    /// <summary>
    /// Find a field by name in the class containing the specified method.
    /// This is used to look up static fields when evaluating expressions.
    /// NOTE: The pdbx file does NOT contain field names, only tokens.
    /// This method returns the type token so the caller can query the device for fields.
    /// </summary>
    /// <param name="assemblyName">Assembly name</param>
    /// <param name="methodToken">Device method token to identify the class context</param>
    /// <param name="fieldName">Name of the field to find (not used - pdbx doesn't have names)</param>
    /// <returns>Field info (nanoCLR token and type token) or null if not found</returns>
    public (uint FieldToken, uint TypeToken, string AssemblyName)? FindFieldByName(
        string assemblyName, uint methodToken, string fieldName)
    {
        // The pdbx file does NOT contain field names - only tokens.
        // We need to use the engine to resolve field names from the device.
        // This method is now deprecated - callers should use GetClassForMethod + engine.ResolveField
        Console.Error.WriteLine($"[DebugBridge] FindFieldByName: pdbx files don't contain field names, returning null");
        Console.Error.WriteLine($"[DebugBridge] FindFieldByName: Use GetClassForMethod + engine.ResolveField to find fields by name");
        return null;
    }

    /// <summary>
    /// Check if symbols are loaded for an assembly
    /// </summary>
    public bool HasSymbolsForAssembly(string assemblyName)
    {
        if (_loadedSymbols.ContainsKey(assemblyName))
            return true;
        if (_loadedSymbols.ContainsKey(assemblyName + ".exe"))
            return true;
        if (_loadedSymbols.ContainsKey(assemblyName + ".dll"))
            return true;
        
        var nameWithoutExt = Path.GetFileNameWithoutExtension(assemblyName);
        return _loadedSymbols.ContainsKey(nameWithoutExt);
    }

    /// <summary>
    /// Get all loaded assembly names
    /// </summary>
    public IEnumerable<string> GetLoadedAssemblies()
    {
        return _loadedSymbols.Keys;
    }

    /// <summary>
    /// Clear all loaded symbols
    /// </summary>
    public void ClearSymbols()
    {
        foreach (var pdbReader in _loadedPdbs.Values)
        {
            pdbReader.Dispose();
        }
        _loadedPdbs.Clear();
        _loadedSymbols.Clear();
        _sequencePointCache.Clear();
        _localVariableNamesCache.Clear();
        _sourceAvailability.Clear();
    }

    private bool IsSourceAvailable(string? path)
        => !string.IsNullOrEmpty(path) && _sourceAvailability.GetOrAdd(path, static source =>
        {
            bool available = File.Exists(ToLocalPath(source, OperatingSystem.IsWindows()));
            if (!available)
            {
                Console.Error.WriteLine($"[DebugBridge] Source file not available, its code won't be debugged: {source}");
            }
            return available;
        });

    /// <summary>
    /// Convert the path of a source file built on the other side of the Windows/WSL boundary
    /// </summary>
    internal static string ToLocalPath(string path, bool isWindows)
    {
        if (isWindows)
        {
            return path.StartsWith("/mnt/", StringComparison.Ordinal) && path.Length > 6 && char.IsAsciiLetter(path[5]) && path[6] == '/'
                ? $"{path[5]}:{path[6..]}"
                : path;
        }

        return path.Length > 2 && char.IsAsciiLetter(path[0]) && path[1] == ':'
            ? $"/mnt/{char.ToLowerInvariant(path[0])}{path[2..].Replace('\\', '/')}"
            : path;
    }

    private void BuildSequencePointCache(PdbxFile pdbxFile, IPdbReader? pdbReader)
    {
        if (pdbxFile.Assembly == null) return;

        var assemblyName = pdbxFile.Assembly.FileName ?? "unknown";
        int methodsWithSymbols = 0;
        int methodsWithoutSymbols = 0;
        
        // Log all method names in this assembly for debugging
        var methodNames = new List<string>();

        foreach (var cls in pdbxFile.Assembly.Classes ?? Array.Empty<PdbxClass>())
        {
            foreach (var method in cls.Methods ?? Array.Empty<PdbxMethod>())
            {
                // Collect method names for logging
                methodNames.Add($"{cls.Name}::{method.Name}");
                
                if (method.Token == null)
                {
                    continue;
                }

                // The CLR token in the pdbx is the metadata token used in the PDB
                // NuGet packages can include PDBs that reference sources only available where they were built
                var pdbSequencePoints = pdbReader?.GetSequencePoints((int)method.Token.CLR)?
                    .Where(pdbSp => IsSourceAvailable(pdbSp.DocumentPath))
                    .ToList();
                if (pdbSequencePoints == null || pdbSequencePoints.Count == 0)
                {
                    methodsWithoutSymbols++;
                    continue;
                }
                methodsWithSymbols++;

                // The statements come from the PDB. The IL map only lists the offsets where the nanoFramework IL
                // diverges from the CLR one (it's empty when they are identical), these aren't statement boundaries.
                var key = $"{assemblyName}::{method.Token.NanoCLR:X8}";
                var sequencePoints = pdbSequencePoints
                    .Select(pdbSp => new SequencePoint
                    {
                        AssemblyName = assemblyName,
                        MethodName = method.Name,
                        MethodToken = method.Token.NanoCLR,
                        ILOffsetCLR = (uint)pdbSp.ILOffset,
                        ILOffsetNanoCLR = method.GetNanoILFromCLRIL((uint)pdbSp.ILOffset),
                        SourceFile = pdbSp.DocumentPath,
                        StartLine = pdbSp.StartLine,
                        StartColumn = pdbSp.StartColumn,
                        EndLine = pdbSp.EndLine,
                        EndColumn = pdbSp.EndColumn
                    })
                    .ToList();

                // Log first method with source info for debugging
                if (methodsWithSymbols == 1)
                {
                    var firstSp = sequencePoints.FirstOrDefault(s => s.SourceFile != null);
                    if (firstSp != null)
                    {
                        Console.Error.WriteLine($"[DebugBridge] Example source mapping: {cls.Name}::{method.Name} -> {firstSp.SourceFile}:{firstSp.StartLine}");
                    }
                }
                
                // Log if we find a Main method
                if (string.Equals(method.Name, "Main", StringComparison.OrdinalIgnoreCase))
                {
                    var firstSp = sequencePoints.FirstOrDefault(s => s.SourceFile != null);
                    Console.Error.WriteLine($"[DebugBridge] Found Main method in {assemblyName}: {cls.Name}::{method.Name}, token=0x{method.Token?.NanoCLR:X8}, source={firstSp?.SourceFile}:{firstSp?.StartLine}");
                }

                // Sort by nanoFramework IL offset
                sequencePoints.Sort((a, b) => a.ILOffsetNanoCLR.CompareTo(b.ILOffsetNanoCLR));
                _sequencePointCache[key] = sequencePoints;
            }
        }

        Console.Error.WriteLine($"[DebugBridge] {assemblyName}: {methodsWithSymbols} methods with source info, {methodsWithoutSymbols} methods without");
        
        // Log all method names to help debug Main method detection
        Console.Error.WriteLine($"[DebugBridge] {assemblyName} methods: {string.Join(", ", methodNames.Take(20))}{(methodNames.Count > 20 ? "..." : "")}");
    }

    public void Dispose()
    {
        if (!_disposed)
        {
            ClearSymbols();
            _disposed = true;
        }
    }
}

/// <summary>
/// Information about a breakpoint location
/// </summary>
public class BreakpointLocation
{
    public string AssemblyName { get; set; } = string.Empty;
    
    /// <summary>
    /// The nanoCLR token from the pdbx file (e.g., 0x06000001 for MethodDef row 1)
    /// </summary>
    public uint MethodToken { get; set; }
    
    /// <summary>
    /// The assembly index from ResolveAllAssemblies (e.g., 1, 2, 3, etc.)
    /// </summary>
    public uint AssemblyIdx { get; set; }
    
    /// <summary>
    /// Gets the device method index in the format expected by the debugger protocol.
    /// Format: (assembly_index << 16) | method_row
    /// This is what should be passed to SetBreakpoints m_md field.
    /// </summary>
    public uint DeviceMethodIndex
    {
        get
        {
            // Extract the method row from the token (bottom 24 bits)
            uint methodRow = MethodToken & 0x00FFFFFF;
            // Shift assembly index and OR with method row
            return (AssemblyIdx << 16) | methodRow;
        }
    }
    
    public uint ILOffset { get; set; }
    public string SourceFile { get; set; } = string.Empty;
    public int Line { get; set; }
    public bool Verified { get; set; }
}

/// <summary>
/// The IL range [Start, End) of a statement, in nanoFramework IL offsets.
/// </summary>
/// <param name="IsStatement">False for the hidden code before the first statement of a method.</param>
internal readonly record struct StatementRange(uint Start, uint End, bool IsStatement);

/// <summary>
/// Information about a source location
/// </summary>
public class SourceLocation
{
    public string SourceFile { get; set; } = string.Empty;
    public int Line { get; set; }
    public int Column { get; set; }
    public int EndLine { get; set; }
    public int EndColumn { get; set; }
}

/// <summary>
/// Information about a method
/// </summary>
public class MethodInfo
{
    public string Name { get; set; } = string.Empty;
    public string ClassName { get; set; } = string.Empty;
    public string AssemblyName { get; set; } = string.Empty;
    public uint Token { get; set; }
    public bool HasSymbols { get; set; }
}

/// <summary>
/// Internal sequence point representation
/// </summary>
internal class SequencePoint
{
    public string AssemblyName { get; set; } = string.Empty;
    public string? MethodName { get; set; }
    public uint MethodToken { get; set; }
    public uint ILOffsetCLR { get; set; }
    public uint ILOffsetNanoCLR { get; set; }
    public string? SourceFile { get; set; }
    public int StartLine { get; set; }
    public int StartColumn { get; set; }
    public int EndLine { get; set; }
    public int EndColumn { get; set; }
}
