# Downloads a pinned Inno Setup installer, verifies its SHA-256 and installs it silently into a dedicated
# folder below the runner's temp directory so the pre-installed runner version is never used.
# Writes only the path of ISCC.exe to the output pipeline; status messages go to the host.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$ProgressPreference = 'SilentlyContinue'

$version = '6.7.4'
$url = 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe'
$expectedSha256 = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'

$baseTemp = if (-not [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
$runId = [System.Guid]::NewGuid().ToString('N')
$downloadDir = Join-Path $baseTemp "inno-setup-download-$runId"
$installDir = (Join-Path $baseTemp "inno-setup-$version-$runId").TrimEnd('\')
$installerPath = Join-Path $downloadDir "innosetup-$version.exe"

New-Item -ItemType Directory -Force -Path $downloadDir | Out-Null
try {
  Write-Host "Downloading Inno Setup $version from $url ..."
  Invoke-WebRequest -Uri $url -OutFile $installerPath | Out-Null

  $actualSha256 = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha256 -ne $expectedSha256.ToLowerInvariant()) {
    throw "SHA-256 mismatch for Inno Setup $($version): expected $expectedSha256, got $actualSha256."
  }
  Write-Host "SHA-256 verified for Inno Setup $version."

  Write-Host "Installing Inno Setup $version into $installDir ..."
  $installArgs = @(
    '/VERYSILENT',
    '/SUPPRESSMSGBOXES',
    '/NORESTART',
    '/SP-',
    '/CURRENTUSER',
    "/DIR=`"$installDir`""
  )
  $process = Start-Process -FilePath $installerPath -ArgumentList $installArgs -Wait -PassThru
  if ($process.ExitCode -ne 0) {
    throw "Inno Setup $version installer failed with exit code $($process.ExitCode)."
  }

  $iscc = Join-Path $installDir 'ISCC.exe'
  if (-not (Test-Path -LiteralPath $iscc -PathType Leaf)) {
    throw "ISCC.exe was not found in $installDir after installing Inno Setup $version."
  }
}
finally {
  Remove-Item -Recurse -Force -LiteralPath $downloadDir -ErrorAction SilentlyContinue
}

Write-Host "Inno Setup $version installed at $iscc"
Write-Output $iscc
