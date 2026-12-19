$ErrorActionPreference = "Stop"

$publisher = "nanoframework"
$extensionName = "nanoframework-vs2022-extension"
$extensionId = "bf694e17-fa5f-4877-9317-6d3664b2689a"
$queryBody = @{
    filters = @(
        @{
            criteria = @(
                @{
                    filterType = 7
                    value = "$publisher.$extensionName"
                }
            )
            pageNumber = 1
            pageSize = 1
            sortBy = 0
            sortOrder = 0
        }
    )
    flags = 16863
    assetTypes = @()
} | ConvertTo-Json -Depth 8
$queryHeaders = @{
    Accept = "application/json; charset=utf-8; api-version=7.2-preview.1"
}

$response = Invoke-RestMethod `
    -Uri "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery" `
    -Method Post `
    -ContentType "application/json" `
    -Headers $queryHeaders `
    -Body $queryBody

$extension = $response.results[0].extensions[0]
if (-not $extension -or
    $extension.publisher.publisherName -ine $publisher -or
    $extension.extensionName -ine $extensionName) {
    throw "The Visual Studio Marketplace query did not return the expected nanoFramework extension."
}

$publishedVersions = @(
    $extension.versions |
        Where-Object { $_.version -match '^\d+(?:\.\d+){1,3}$' } |
        Sort-Object { [version]$_.version } -Descending
)
if ($publishedVersions.Count -eq 0) {
    throw "The nanoFramework extension has no published stable versions."
}

$version = $publishedVersions[0].version
$downloadUrl = "https://marketplace.visualstudio.com/_apis/public/gallery/publishers/$publisher/vsextensions/$extensionName/$version/vspackage"
$packagePath = Join-Path ([IO.Path]::GetTempPath()) "nanoframework-vsix-$([guid]::NewGuid().ToString('N')).vsix"

try {
    Invoke-WebRequest -Uri $downloadUrl -OutFile $packagePath
    $sha256 = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($packagePath)
    try {
        $manifestEntry = $archive.GetEntry("extension.vsixmanifest")
        if (-not $manifestEntry) {
            throw "The Marketplace download does not contain extension.vsixmanifest."
        }

        $reader = [IO.StreamReader]::new($manifestEntry.Open())
        try {
            [xml]$manifest = $reader.ReadToEnd()
        }
        finally {
            $reader.Dispose()
        }
    }
    finally {
        $archive.Dispose()
    }

    $identity = $manifest.PackageManifest.Metadata.Identity
    if ($identity.Id -ine $extensionId -or
        $identity.Publisher -ine $publisher -or
        $identity.Version -ne $version) {
        throw "The downloaded VSIX identity does not match the Marketplace listing for version $version."
    }

    $buildScriptPath = Join-Path $PSScriptRoot "build.ps1"
    $buildScript = [IO.File]::ReadAllText($buildScriptPath)
    $pattern = '(?ms)(Family = "v2"\r?\n\s+GalleryId = "' + $extensionId + '"\r?\n\s+Version = ")[^"]+("\r?\n\s+Url = ")[^"]+("\r?\n\s+Sha256 = ")[^"]+(")'
    $pinMatches = [regex]::Matches($buildScript, $pattern)
    if ($pinMatches.Count -ne 1) {
        throw "Expected one v2 VSIX pin in scripts/build.ps1; found $($pinMatches.Count)."
    }

    $match = $pinMatches[0]
    $replacement = $match.Groups[1].Value +
        "v$version" +
        $match.Groups[2].Value +
        $downloadUrl +
        $match.Groups[3].Value +
        $sha256 +
        $match.Groups[4].Value
    $updatedBuildScript = $buildScript.Substring(0, $match.Index) +
        $replacement +
        $buildScript.Substring($match.Index + $match.Length)

    if ($updatedBuildScript -cne $buildScript) {
        [IO.File]::WriteAllText(
            $buildScriptPath,
            $updatedBuildScript,
            [Text.UTF8Encoding]::new($false)
        )
        Write-Host "Updated the v2 VSIX pin to $version ($sha256)."
    }
    else {
        Write-Host "The v2 VSIX pin is already current at $version."
    }

    if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_OUTPUT)) {
        [IO.File]::AppendAllText(
            $env:GITHUB_OUTPUT,
            "version=$version`nsha256=$sha256`n",
            [Text.UTF8Encoding]::new($false)
        )
    }
}
finally {
    if (Test-Path -LiteralPath $packagePath) {
        Remove-Item -LiteralPath $packagePath -Force -ErrorAction SilentlyContinue
    }
}
