#!/usr/bin/env python3
"""Verify exact local VSIX allowlist, inner manifest and bundle payloads."""
import hashlib,json,pathlib,stat,sys,zipfile,xml.etree.ElementTree as ET
root=pathlib.Path(__file__).resolve().parent.parent
pkg=json.loads((root/'package.json').read_text(encoding='utf8'))
file=pathlib.Path(sys.argv[1]) if len(sys.argv)>1 else root/f"{pkg['name']}-{pkg['version']}.vsix"
expected={
 '[Content_Types].xml':None,'extension.vsixmanifest':None,
 'extension/LICENSE.txt':'LICENSE','extension/THIRD_PARTY_LICENSES.txt':'THIRD_PARTY_LICENSES.txt',
 'extension/changelog.md':'CHANGELOG.md','extension/readme.md':'README.md','extension/package.json':'package.json',
 'extension/assets/app.png':'assets/app.png','extension/dist/extension.cjs':'dist/extension.cjs',
 'extension/dist/editor.js':'dist/editor.js','extension/dist/editor.css':'dist/editor.css',
}
def digest(data):return hashlib.sha256(data).hexdigest()
with zipfile.ZipFile(file) as z:
 names=z.namelist()
 assert len(names)==len(set(names)) and set(names)==set(expected),names
 assert z.testzip() is None
 for info in z.infolist():
  assert not stat.S_ISLNK(info.external_attr>>16)
 for name,src in expected.items():
  if src is None:continue
  data=z.read(name)
  if src=='package.json':
   inside=json.loads(data.decode('utf8'))
   assert inside['extensionKind']==['workspace']
   assert inside['contributes']['customEditors'][0]['priority']=='option'
   for key in ['name','publisher','version','main','engines','extensionKind','contributes','activationEvents','capabilities']:
    assert inside[key]==pkg[key],key
  else:assert data==(root/src).read_bytes(),name
 identity=ET.fromstring(z.read('extension.vsixmanifest')).find('.//{*}Identity')
 assert identity is not None
 assert identity.attrib['Publisher']==pkg['publisher']
 assert identity.attrib['Id']==pkg['name'] and identity.attrib['Version']==pkg['version']
 print(json.dumps({'vsix':file.name,'bytes':file.stat().st_size,'sha256':digest(file.read_bytes()),'entries':len(names),'payloads':{src:digest(z.read(name)) for name,src in expected.items() if src and src.startswith('dist/')}},indent=2))
