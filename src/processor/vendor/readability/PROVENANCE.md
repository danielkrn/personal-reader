# Mozilla Readability vendor source

These upstream files are copied without source modifications from `mozilla/readability` tag `0.6.0`, commit `04fd32f72b448c12b02ba6c40928b67e510bac49`:

- `index.js` — blob `9d2c528a285fa25281e7c85b50885e529087a860`
- `Readability.js` — blob `ad32a65c6b094139204ee8af9ae0d2c3a2d72da9`
- `Readability-readerable.js` — blob `e50a6e8a9b6e409a39adff0b77d35159cd9deb74`
- `package.json` — blob `8d5a4e9064ceb2af87e20a500d9dc3cedc66b694`
- `LICENSE.md` — blob `ca8e58b203b6d96bca8a838b1104496e32dab70d`

The processor uses the upstream `Readability.js` entry with jsdom. The DOM is inert, scripts are disabled, and jsdom's resource loader is not enabled. Mozilla Readability is licensed under Apache-2.0; see `LICENSE.md`.
