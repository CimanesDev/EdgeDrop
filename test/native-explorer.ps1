param([string]$FilePath)
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject Shell.Application
$target = [IO.Path]::GetFullPath($FilePath)
$folder = [IO.Path]::GetDirectoryName($target)
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    foreach ($window in $shell.Windows()) {
        try {
            $document = $window.Document
            if ($document.Folder.Self.Path -ne $folder) { continue }
            foreach ($selected in $document.SelectedItems()) {
                if ($selected.Path -eq $target) {
                    $window.Quit()
                    return
                }
            }
        } catch {}
    }
    Start-Sleep -Milliseconds 150
}
throw "Explorer did not select the file in $folder"
