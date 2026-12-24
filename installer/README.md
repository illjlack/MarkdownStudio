# Windows optional installer

Portable package remains the default distribution. Optional installer source targets Inno Setup 6.x and requires a verified Windows package. Compile on an authorized Windows CI runner with the official Inno Setup compiler:

```powershell
ISCC.exe "/DPortableDir=C:\path\MarkdownStudio-win32-x64" "/DAppVersion=0.3.0" "/DOutputFolder=C:\path\release" installer/MarkdownStudio.iss
```

The installer is per-user, needs no elevation, never sets the default Markdown app, and does not uninstall document folders or application user data. The Open-with association is opt-in. Do not publish this installer before compiling and testing install, launch, update, and uninstall in an isolated Windows session; the cloud Linux source alone is not an acceptance result.

Open-with integration also requires native startup handling of a user-selected Markdown pathname; confirm that the product reads only an explicit file argument and shows the requested document through the normal authorization/dirty-tab path. If that integration is not complete, omit the optional association task from release.
