Describe "Windows release lifecycle evidence" {
    BeforeAll {
        $lifecycle = Join-Path $PSScriptRoot "test-release-lifecycle.ps1"
        $current = (Get-Content "$PSScriptRoot/../version.json" -Raw | ConvertFrom-Json).version
        $fixture = (Get-Content "$PSScriptRoot/../src-tauri/tauri.lifecycle.previous.conf.json" -Raw | ConvertFrom-Json).version
        $savedAppData = $env:APPDATA
        $env:APPDATA = $TestDrive

        # The test files only contain an MZ prefix and a version. Never run an installer.
        $setup = Join-Path $TestDrive "setup.exe"
        $previous = Join-Path $TestDrive "previous.exe"
        $archive = Join-Path $TestDrive "portable.zip"
        [IO.File]::WriteAllText($setup, "MZ$current")
        [IO.File]::WriteAllText("$TestDrive/Notgram.exe", "MZ$current")
        [IO.File]::WriteAllText("$TestDrive/LICENSE.txt", "test")
        Compress-Archive -LiteralPath "$TestDrive/Notgram.exe", "$TestDrive/LICENSE.txt" -DestinationPath $archive
        [IO.File]::WriteAllText("$archive.sha256", "$((Get-FileHash $archive).Hash)  portable.zip")
        $options = @{
            InstallerPath = $setup
            PortableArchive = $archive
            DataIdentifier = "dev.notgram.desktop.lifecycle"
            ExecuteInstaller = $true
            AllowLocalInstallerMutation = $true
            AllowUnsignedIsolated = $true
        }
        Mock Get-Item {
            @{ VersionInfo = @{ ProductVersion = [IO.File]::ReadAllText($LiteralPath).Substring(2) } }
        } -ParameterFilter { $LiteralPath -like "*.exe" }
        Mock Start-Process {
            $arguments = $ArgumentList -join " "
            if ($arguments -match '^/S /D=(.+)$') {
                $target = $Matches[1]
                [IO.Directory]::CreateDirectory($target) | Out-Null
                [IO.File]::Copy($FilePath, "$target/Notgram.exe", $true)
                [IO.File]::WriteAllText("$target/uninstall.exe", "MZ")
            } elseif ($arguments -eq "/S") {
                [IO.File]::Delete((Join-Path (Split-Path $FilePath) "Notgram.exe"))
            } elseif ($arguments -match '^--notgram-release-probe="(.+)"$') {
                $output = $Matches[1]
                $installed = (Split-Path (Split-Path $FilePath) -Leaf) -eq "installed"
                $product = [IO.File]::ReadAllText($FilePath).Substring(2)
                $probe = @{
                    schemaVersion = 1
                    runtimeVerified = $true
                    distribution = if ($installed) { "installed" } else { "portable" }
                    version = if ($product -eq $current) { $current } else { $oldProbe }
                }
                [IO.File]::WriteAllText($output, ($probe | ConvertTo-Json))
            } else {
                throw "Unexpected process invocation."
            }
            @{ ExitCode = 0 }
        }
    }

    AfterAll { $env:APPDATA = $savedAppData }

    It "checks the old release before the upgrade and the candidate afterwards" {
        $oldProbe = "0.5.0-rc.1"
        [IO.File]::WriteAllText($previous, "MZ$oldProbe")
        $outputPath = Join-Path $TestDrive "upgrade.json"
        & $lifecycle @options -PreviousInstallerPath $previous -PreviousVersion $oldProbe -EvidencePath $outputPath
        $result = Get-Content $outputPath -Raw | ConvertFrom-Json
        $result.installer.startupProbeVersion | Should Be $oldProbe
        $result.installer.inPlaceUpgrade | Should Be "passed"
        $result.installer.dataIdentifier | Should Be $options.DataIdentifier
        $result.installer.signatureRequired | Should Be $false
    }

    It "rejects an old installation reporting the candidate version" {
        $oldProbe = $current
        [IO.File]::WriteAllText($previous, "MZ0.5.0-rc.1")
        $outputPath = Join-Path $TestDrive "invalid.json"
        { & $lifecycle @options -PreviousInstallerPath $previous -PreviousVersion "0.5.0-rc.1" -EvidencePath $outputPath } |
            Should Throw "Release probe result is invalid"
        Test-Path $outputPath | Should Be $false
    }

    It "distinguishes the same-source Tauri fixture from a previous release" {
        $oldProbe = $current
        [IO.File]::WriteAllText($previous, "MZ$fixture")
        $outputPath = Join-Path $TestDrive "fixture.json"
        & $lifecycle @options -PreviousInstallerPath $previous -PreviousVersion $fixture -EvidencePath $outputPath
        $result = Get-Content $outputPath -Raw | ConvertFrom-Json
        $result.installer.previousVersion | Should Be $fixture
        $result.installer.startupProbeVersion | Should Be $current
    }

    It "does not count a same-version replacement as an upgrade" {
        $outputPath = Join-Path $TestDrive "replacement.json"
        { & $lifecycle @options -PreviousInstallerPath $setup -PreviousVersion $current -EvidencePath $outputPath } |
            Should Throw "same-version replacement"
        & $lifecycle @options -EvidencePath $outputPath
        $result = Get-Content $outputPath -Raw | ConvertFrom-Json
        $result.installer.transition | Should Be "same-version-replacement"
        $result.installer.startupProbeVersion | Should Be $current
    }

    It "keeps artifact-only evidence separate from installation" {
        $outputPath = Join-Path $TestDrive "artifact.json"
        & $lifecycle -InstallerPath $setup -PortableArchive $archive -EvidencePath $outputPath
        $result = Get-Content $outputPath -Raw | ConvertFrom-Json
        $result.portable.dataRetained | Should Be "passed"
        $result.installer.mode | Should Be "artifact-only"
        $result.installer.startup | Should Be "not-run"
        $result.installer.inPlaceUpgrade | Should Be "not-run"
        $result.installer.uninstall | Should Be "not-run"
        $result.installer.dataRetained | Should Be "not-run"
        $result.installer.explicitCleanup | Should Be "not-run"
    }

    It "rejects an unsigned previous installer before installation" {
        $outputPath = Join-Path $TestDrive "unsigned.json"
        [IO.File]::WriteAllText($previous, "MZ0.5.0-rc.1")
        $signed = $options.Clone()
        $signed.AllowUnsignedIsolated = $false
        Mock Get-AuthenticodeSignature {
            if ($LiteralPath -eq $previous) { return @{ Status = "NotSigned" } }
            @{ Status = "Valid" }
        }
        { & $lifecycle @signed -PreviousInstallerPath $previous -PreviousVersion "0.5.0-rc.1" -EvidencePath $outputPath } |
            Should Throw "valid Authenticode installer"
        Assert-MockCalled Start-Process -Scope It -Times 0 -ParameterFilter { $FilePath -eq $previous }
        Test-Path $outputPath | Should Be $false
    }
}
