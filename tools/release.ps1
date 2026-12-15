# Run after committing a version bump. Release only the tested commit.
param([Parameter(Mandatory)][string]$NotesFile)
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$notes = (Resolve-Path -LiteralPath $NotesFile).Path
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
$commit = git rev-parse HEAD
if ($LASTEXITCODE -or (git status --porcelain) -or (git branch --show-current) -ne 'main') {
  throw 'Start from a clean main branch.'
}
pnpm test
if ($LASTEXITCODE) { throw 'Tests failed.' }
pnpm dist
if ($LASTEXITCODE) { throw 'Packaging failed.' }
$installer = "dist/ChatGPT-Local-$version-win-x64.exe"
$portable = "dist/ChatGPT-Local-$version-portable.exe"
$manifest = Get-Content dist/latest.yml
$hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes((Resolve-Path $installer).Path)))
if ($manifest -notcontains "version: $version" -or $manifest -notcontains "sha512: $hash" -or
    $manifest -notcontains "path: $(Split-Path $installer -Leaf)" -or !(Test-Path $portable) -or !(Test-Path "$installer.blockmap")) {
  throw 'Release assets do not match the app version and checksum.'
}
if ((git status --porcelain) -or (git rev-parse HEAD) -ne $commit) { throw 'Source changed during build.' }
git push origin main
if ($LASTEXITCODE) { throw 'Could not sync main.' }
$flags = @()
if ($version.Contains('-')) { $flags += '--prerelease' }
gh release create $tag $installer "$installer.blockmap" $portable dist/latest.yml --target $commit --title "ChatGPT Local $version" --notes-file $notes @flags
if ($LASTEXITCODE) { throw 'Release failed. Check GitHub for a partial draft.' }
