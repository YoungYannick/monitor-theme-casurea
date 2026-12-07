$Utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $Utf8
$OutputEncoding = $Utf8

$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot

$BuildDirectory = Join-Path $ProjectRoot '.map-geography-build'
$GeoJsonPath = Join-Path $BuildDirectory 'units.geojson'
$BuilderPath = Join-Path $ProjectRoot 'scripts\build-map-geography.mjs'
$OutputPath = Join-Path $ProjectRoot 'src\lib\map-geography.json'

# Natural Earth v5.1.2
$SourceUrl = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_map_units.geojson'

$BuildFailed = $false

function Wait-ForExit {
    Write-Host ''
    Write-Host '按任意键退出...' -ForegroundColor DarkGray
    [void][Console]::ReadKey($true)
}

try {
    Push-Location $ProjectRoot

    if (-not (Test-Path -LiteralPath $BuilderPath -PathType Leaf)) {
        throw '未找到构建脚本：scripts\build-map-geography.mjs'
    }

    $Node = Get-Command node.exe -ErrorAction Stop
    $Npm = Get-Command npm.cmd -ErrorAction Stop
    $Curl = Get-Command curl.exe -ErrorAction Stop

    # 目录已存在则保留复用；数据与工具逐项检查，齐全就跳过对应步骤
    if (-not (Test-Path -LiteralPath $BuildDirectory)) {
        New-Item -ItemType Directory -Path $BuildDirectory -Force | Out-Null
    }

    $HasData = (Test-Path -LiteralPath $GeoJsonPath -PathType Leaf) -and ((Get-Item -LiteralPath $GeoJsonPath).Length -gt 0)

    if ($HasData) {
        Write-Host ''
        Write-Host '[1/3] 已存在 Natural Earth 数据，跳过下载' -ForegroundColor DarkGray
    }
    else {
        Write-Host ''
        Write-Host '[1/3] 下载 Natural Earth 数据...' -ForegroundColor Cyan

        & $Curl.Source -fL --max-time 300 -o $GeoJsonPath $SourceUrl

        if ($LASTEXITCODE -ne 0) {
            throw "Natural Earth 数据下载失败，退出代码：$LASTEXITCODE"
        }

        if (-not (Test-Path -LiteralPath $GeoJsonPath -PathType Leaf)) {
            throw '下载失败：没有生成 GeoJSON 文件'
        }

        if ((Get-Item -LiteralPath $GeoJsonPath).Length -eq 0) {
            throw '下载失败：GeoJSON 文件为空'
        }
    }

    $ToolPackages = @('d3-geo', 'topojson-client', 'topojson-server', 'topojson-simplify')
    $HasTools = $true
    foreach ($Package in $ToolPackages) {
        if (-not (Test-Path -LiteralPath (Join-Path $BuildDirectory "node_modules\$Package\package.json") -PathType Leaf)) {
            $HasTools = $false
            break
        }
    }

    if ($HasTools) {
        Write-Host ''
        Write-Host '[2/3] 构建期工具已就绪，跳过安装' -ForegroundColor DarkGray
    }
    else {
        Write-Host ''
        Write-Host '[2/3] 安装构建期工具（临时目录）...' -ForegroundColor Cyan

        & $Npm.Source install `
            --prefix $BuildDirectory `
            --save-exact `
            --no-audit `
            --no-fund `
            --loglevel=error `
            'd3-geo@3.1.2' `
            'topojson-client@3.1.0' `
            'topojson-server@3.0.1' `
            'topojson-simplify@3.0.3'

        if ($LASTEXITCODE -ne 0) {
            throw "构建工具安装失败，退出代码：$LASTEXITCODE"
        }
    }

    Write-Host ''
    Write-Host '[3/3] 重建 src/lib/map-geography.json...' -ForegroundColor Cyan

    & $Node.Source $BuilderPath $GeoJsonPath $OutputPath $BuildDirectory

    if ($LASTEXITCODE -ne 0) {
        throw "地图数据构建失败，退出代码：$LASTEXITCODE"
    }

    if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf)) {
        throw '构建结束，但未找到输出文件'
    }

    Write-Host ''
    Write-Host '地图数据重建成功' -ForegroundColor Green

}
catch {
    $BuildFailed = $true

    Write-Host ''
    Write-Host '构建失败：' -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
}
finally {
    Pop-Location
}

if ($BuildFailed) {
    Write-Host ''
    Write-Host '临时目录保留，供排查使用：' -ForegroundColor Yellow
    Write-Host $BuildDirectory -ForegroundColor Yellow
    Wait-ForExit
    exit 1
}

Write-Host ''
$Cleanup = Read-Host '是否清理临时目录？[Y/n]'
if ($Cleanup -eq '' -or $Cleanup -match '^[Yy]') {
    if (Test-Path -LiteralPath $BuildDirectory) {
        try {
            Remove-Item -LiteralPath $BuildDirectory -Recurse -Force
            Write-Host '临时构建目录已清理' -ForegroundColor Green
        }
        catch {
            Write-Host '警告：临时构建目录清理失败' -ForegroundColor Yellow
        }
    }
}
else {
    Write-Host '临时目录保留：' -ForegroundColor Yellow
    Write-Host $BuildDirectory -ForegroundColor Yellow
}

Write-Host ''
Write-Host '完成：src\lib\map-geography.json 已更新' -ForegroundColor Green
Wait-ForExit
exit 0
