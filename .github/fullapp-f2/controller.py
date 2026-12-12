#!/usr/bin/env python3
"""One hosted full-app build. No local build, retry, cleanup, or benchmark."""
import base64,datetime,hashlib,json,os,re,shutil,stat,subprocess,sys,traceback,zipfile
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
PIN='e6ee17e3c644be47fd6c00d293356806bf2e98f8'
CI_PARENT='915c28ad4da7fac3978a2f32ab86b7874e3dd680'
TREES={'ExpoLyrics':'52d56ec33d1f76bd74a234995dcfae822e5fc394','native':'f5332b040e1a2e522950c35b80a2c36a25d1b6f9','vendor':'5e535a71a30c44874f6bdb6ec8392469488c73f4'}
SIGNING_KEYS=('ANDROID_KEYSTORE_BASE64','ANDROID_KEYSTORE_PASSWORD','ANDROID_KEY_ALIAS','ANDROID_KEY_PASSWORD')
SELECTED_BRANCH='ci/fullapp-f2-dec12-35cc64549d'
os.umask(0o077)
SOURCE=Path(os.environ['GITHUB_WORKSPACE'])/'source'
CONTROL=Path(__file__).resolve().parent
ROOT=Path(os.environ['RUNNER_TEMP'])/('fullapp-f2-'+os.environ['GITHUB_RUN_ID'])
E=None
JDK_ROOT=None
JDK_INITIAL=None
def need(v,s):
 if not v:raise RuntimeError(s)
def sha(p):
 with p.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def save(name,obj):
 with (E/name).open('x') as f:json.dump(obj,f,indent=2);f.flush();os.fsync(f.fileno())
def unsigned_env(env):
 return {k:v for k,v in env.items() if k not in SIGNING_KEYS}
def output(args,cwd=None):
 return subprocess.check_output(args,cwd=cwd,env=unsigned_env(os.environ),text=True).strip()
def scrubbed_stream(source,sink,secrets):
 tokens=sorted({v.encode() for v in secrets if v},key=len,reverse=True)
 keep=max(map(len,tokens),default=1)-1
 pending=b''
 while True:
  chunk=source.read(65536)
  pending+=chunk
  while pending:
   limit=len(pending) if not chunk else max(0,len(pending)-keep)
   if not limit:break
   matches=[(pending.find(t),t) for t in tokens if pending.find(t)>=0]
   first=min(matches,key=lambda x:(x[0],-len(x[1]))) if matches else None
   if first is not None and first[0]<limit:
    pos,token=first;sink.write(pending[:pos]+b'[REDACTED]');pending=pending[pos+len(token):]
   else:sink.write(pending[:limit]);pending=pending[limit:];break
  if not chunk:break

def tree_manifest(root):
 rows=[]
 for p in sorted(root.rglob('*')):
  s=p.lstat()
  if stat.S_ISLNK(s.st_mode):rows.append((str(p.relative_to(root)),s.st_mode,os.readlink(p)))
  elif stat.S_ISREG(s.st_mode):rows.append((str(p.relative_to(root)),s.st_mode,s.st_size,sha(p)))
  elif not stat.S_ISDIR(s.st_mode):raise RuntimeError('Special file in manifest')
 return rows
# Reuses the independently reviewed benchmark official-package/payload approach.
SDK_PINS={
 'cmdline-tools;19.0':('19.0','commandlinetools-linux-13114758_latest.zip','5fdcc763663eefb86a5b8879697aa6088b041e70'),
 'cmake;3.30.5':('3.30.5','cmake-3.30.5-linux.zip','c999a37fa18cb3e24dc003386cffe1d86add91b5'),
}
def official_download(name,stage):
 need(re.fullmatch(r'[A-Za-z0-9_.-]+',name),'Unsafe official archive name')
 target=stage/name
 need(not target.exists() and not target.is_symlink(),'Archive destination exists')
 url='https://dl.google.com/android/repository/'+name
 with urllib.request.urlopen(url,timeout=240) as response:
  need(response.url==url,'Unexpected official download redirect')
  with target.open('xb') as sink:shutil.copyfileobj(response,sink)
 return target
def official_entry(catalog,package):
 entries=catalog.findall("remotePackage[@path='"+package+"']")
 need(len(entries)==1,'Missing or ambiguous official package '+package)
 remote=entries[0]
 archives=[a for a in remote.findall('archives/archive') if a.findtext('host-os') in (None,'linux')]
 need(len(archives)==1,'Ambiguous Linux archive '+package)
 need(remote.find('channelRef').get('ref')=='channel-0','Nonstable package')
 return remote,archives[0]
def revision(element):
 return '.'.join(x.text for x in element)
def check_payload(root,archive):
 need(root.is_dir() and not root.is_symlink(),'Missing real payload root')
 root=root.resolve(strict=True)
 names=set()
 with zipfile.ZipFile(archive) as payload:
  props=[n for n in payload.namelist() if n.split('/')[-1]=='source.properties' and n.count('/')<=1]
  need(len(props)==1,'Ambiguous payload prefix')
  prefix=props[0].removesuffix('source.properties')
  for entry in payload.infolist():
   need(entry.filename.startswith(prefix),'Unexpected payload prefix')
   relative=entry.filename[len(prefix):]
   if not relative:continue
   parts=Path(relative).parts
   need(not Path(relative).is_absolute() and '..' not in parts and '\\' not in relative,'Unsafe payload path')
   need(relative not in names,'Duplicate archive entry');names.add(relative)
   target=root/relative
   need(target.resolve().is_relative_to(root),'Escaping installed payload')
   mode=entry.external_attr>>16
   if entry.is_dir():
    need(target.is_dir() and not target.is_symlink(),'Missing payload directory')
   elif stat.S_ISLNK(mode):
    need(target.is_symlink() and os.readlink(target)==payload.read(entry).decode(),'Payload link mismatch')
   else:
    need(stat.S_ISREG(target.lstat().st_mode),'Nonregular payload')
    need(target.stat().st_size==entry.file_size,'Payload size mismatch')
    need(not mode&0o111 or os.access(target,os.X_OK),'Payload executable missing')
    with payload.open(entry) as original,target.open('rb') as installed:
     need(hashlib.file_digest(original,'sha256').digest()==hashlib.file_digest(installed,'sha256').digest(),'Payload hash mismatch')
 # Reject extra executable/library payload, allow only sdkmanager-generated metadata.
 actual={str(p.relative_to(root)) for p in root.rglob('*') if not p.is_dir() or p.is_symlink()}
 allowed={n.rstrip('/') for n in names}
 need(actual<=allowed|{'package.xml','.installer/.installData'},'Unexpected installed payload entries')
 return tree_manifest(root)
def source_properties(root):
 path=root/'source.properties'
 need(path.is_file() and not path.is_symlink(),'Missing real source.properties')
 props={}
 for line in path.read_text().splitlines():
  if not line.strip() or line.lstrip().startswith(('#','!')):continue
  need('=' in line,'Malformed source.properties')
  key,value=(part.strip() for part in line.split('=',1))
  need(key and key not in props,'Ambiguous source.properties key')
  props[key]=value
 return props
def verify_official(catalog,package,root,stage,pinned=None,require_package_xml=True):
 remote,archive=official_entry(catalog,package)
 version=revision(remote.find('revision'))
 name=archive.findtext('complete/url');checksum=archive.findtext("complete/checksum[@type='sha1']")
 need(re.fullmatch('[0-9a-f]{40}',checksum or ''),'Missing SHA1')
 if pinned is not None:need((version,name,checksum)==pinned,'Official pin changed')
 path=official_download(name,stage)
 need(path.stat().st_size==int(archive.findtext('complete/size')),'Official archive size mismatch')
 with path.open('rb') as stream:need(hashlib.file_digest(stream,'sha1').hexdigest()==checksum,'Official archive SHA1 mismatch')
 metadata=root/'package.xml'
 need(not metadata.is_symlink(),'Redirected installed package metadata')
 if require_package_xml or metadata.exists():
  local=ET.parse(metadata).findall('.//{*}localPackage')
  need(len(local)==1 and local[0].get('path')==package,'Installed package metadata mismatch')
  rev=local[0].find('{*}revision')
  need(rev.find('{*}preview') is None,'Preview installed package')
  need(tuple(int(rev.findtext('{*}'+k,'0')) for k in ('major','minor','micro'))==
       tuple(int(remote.findtext('revision/'+k,'0')) for k in ('major','minor','micro')),'Installed revision mismatch')
 props=source_properties(root)
 need(props.get('Pkg.Revision','')==version,'source.properties revision mismatch')
 manifest=check_payload(root,path)
 return {'package':package,'version':version,'archive':name,'size':path.stat().st_size,'sha1':checksum,'sha256':sha(path),'manifest':manifest}
def verify_hosted_manager(manager,stage,catalog):
 root=manager.parent.parent
 props=source_properties(root)
 # Archive-extracted hosted tools legitimately lack sdkmanager-generated package.xml.
 # Record observed metadata before selection, retaining failures without inventing XML.
 save('hosted-sdkmanager-layout.json',{'root':str(root),'launcher':str(manager),
      'source_properties':(root/'source.properties').read_text(),
      'package_xml_present':(root/'package.xml').exists(),
      'package_xml':(root/'package.xml').read_text() if (root/'package.xml').is_file() and not (root/'package.xml').is_symlink() else None})
 version=props.get('Pkg.Revision','')
 need(re.fullmatch(r'[0-9]+\.[0-9]+(?:\.[0-9]+)?',version or ''),'Unknown hosted manager revision')
 package=props.get('Pkg.Path','')
 need(package=='cmdline-tools;'+version,'Hosted source.properties path/revision mismatch')
 remote,_=official_entry(catalog,package)
 need(revision(remote.find('revision'))==version,'Hosted source.properties differs from official manifest')
 receipt=verify_official(catalog,package,root,stage,require_package_xml=False)
 need(manager==root/'bin/sdkmanager' and not manager.is_symlink() and os.access(manager,os.X_OK),'Unexpected hosted launcher')
 save('hosted-sdkmanager-provenance.json',receipt)
 return tree_manifest(root)
def verify_private_hermes_sdk(catalog,sdk,stage):
 receipts={}
 for package,pin in SDK_PINS.items():
  root=sdk.joinpath(*package.split(';'))
  receipts[package]=verify_official(catalog,package,root,stage,pin)
 launcher=sdk/'cmdline-tools/latest/bin/sdkmanager'
 need(launcher.is_symlink(),'Expected private launcher link')
 expected=sdk/'cmdline-tools/19.0/bin/sdkmanager'
 need(launcher.resolve(strict=True)==expected.resolve(strict=True) and os.access(launcher,os.X_OK),'Private launcher identity mismatch')
 need((sdk/'cmake/3.30.5/bin/cmake').is_file() and os.access(sdk/'cmake/3.30.5/bin/cmake',os.X_OK),'Hermes CMake executable absent')
 save('private-hermes-sdk.json',receipts)
 return {package:tree_manifest(sdk.joinpath(*package.split(';'))) for package in SDK_PINS}
def cgroup():
 rel=next(x.split(':',2)[2] for x in Path('/proc/self/cgroup').read_text().splitlines() if x.startswith('0::'))
 p=Path('/sys/fs/cgroup')/rel.lstrip('/')
 if not (p/'memory.max').exists():p=Path('/sys/fs/cgroup')
 data={n:(p/n).read_text().strip() for n in ('memory.max','memory.current','memory.peak','memory.events') if (p/n).exists()}
 data['path']=str(p)
 return data
def run(name,args,cwd=None,env=None,signing_keys=()):
 need(re.fullmatch('[a-z0-9-]+',name),'Unsafe phase')
 need(set(signing_keys)<=set(SIGNING_KEYS),'Unknown signing key')
 values=[os.environ[k] for k in SIGNING_KEYS if os.environ.get(k)]
 child_env=unsigned_env(ENV if env is None else env)
 child_env.update({k:os.environ[k] for k in signing_keys})
 def redact(value):
  for secret in sorted(values,key=len,reverse=True):value=value.replace(secret,'[REDACTED]')
  return value
 record={'argv':[redact(a) for a in args],'cwd':str(cwd or SOURCE),'started':datetime.datetime.now(datetime.timezone.utc).isoformat()}
 save(name+'-requested.json',record)
 with (E/(name+'.log')).open('xb') as f:
  child=subprocess.Popen(args,cwd=cwd or SOURCE,env=child_env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=False)
  receipt_error=None
  try:
   save(name+'-started.json',{'pid':child.pid,'boot_id':Path('/proc/sys/kernel/random/boot_id').read_text().strip(),'pid_stat':(Path('/proc')/str(child.pid)/'stat').read_text()})
  except BaseException as exc:receipt_error=exc
  finally:
   try:scrubbed_stream(child.stdout,f,values)
   finally:
    child.stdout.close();rc=child.wait()
  f.flush();os.fsync(f.fileno())
 save(name+'-wait.json',{'pid':child.pid,'returncode':rc,'log_sha256':sha(E/(name+'.log')),'cgroup':cgroup(),'free_bytes':shutil.disk_usage(ROOT).free})
 if receipt_error is not None:raise receipt_error
 need(rc==0,'Phase failed, no retry: '+name)
def clean_source():
 need(output(['git','rev-parse','HEAD'],SOURCE)==PIN,'Wrong source revision')
 need(output(['git','diff','--name-only','HEAD'],SOURCE)=='','Tracked source changed')
 for path,expected in TREES.items():need(output(['git','rev-parse','HEAD:'+path],SOURCE)==expected,'Wrong source tree')
def verify_identities():
 expected=os.environ.get('GITHUB_SHA','')
 need(re.fullmatch('[0-9a-f]{40}',expected),'Invalid CI commit identity')
 need(expected!=PIN,'CI and app commits must remain distinct')
 need(os.environ.get('GITHUB_REF')=='refs/heads/'+SELECTED_BRANCH,'Unexpected workflow branch')
 need(os.environ.get('GITHUB_REF_NAME')==SELECTED_BRANCH,'Unexpected branch name')
 need(os.environ.get('GITHUB_EVENT_NAME')=='workflow_dispatch','Manual dispatch required')
 need(os.environ.get('GITHUB_REPOSITORY')=='kineticron/KineSync','Wrong repository')
 checkout=CONTROL.parents[1]
 actual=output(['git','rev-parse','HEAD'],checkout)
 need(actual==expected,'Controller checkout does not match dispatched CI commit')
 need(output(['git','rev-parse','HEAD^'],checkout)==CI_PARENT,'CI commit is not a direct child of reviewed controller 915c28ad')
 need(output(['git','diff','--name-only','HEAD'],checkout)=='','Controller checkout modified')
 ci_trees={p:output(['git','rev-parse','HEAD:'+p],checkout) for p in TREES}
 need(ci_trees==TREES,'CI commit app trees differ from pinned app e6ee17')
 clean_source()
 app=output(['git','rev-parse','HEAD'],SOURCE)
 app_trees={p:output(['git','rev-parse','HEAD:'+p],SOURCE) for p in TREES}
 return {'ci_commit':actual,'github_sha':expected,'ci_parent':CI_PARENT,'app_commit':app,'ci_app_trees':ci_trees,'app_trees':app_trees,'selected_branch':SELECTED_BRANCH,'github_ref':os.environ['GITHUB_REF'],'run_id':os.environ['GITHUB_RUN_ID'],'run_attempt':os.environ['GITHUB_RUN_ATTEMPT'],'repository':os.environ['GITHUB_REPOSITORY'],'event':os.environ['GITHUB_EVENT_NAME'],'controller_files_sha256':{p.name:sha(p) for p in CONTROL.iterdir() if p.is_file()}}
def main():
 global E,ENV,JDK_ROOT,JDK_INITIAL
 need(os.environ.get('GITHUB_ACTIONS')=='true','Hosted only')
 need(os.environ.get('RUNNER_ENVIRONMENT')=='github-hosted','Not github-hosted')
 need(not ROOT.exists() and not ROOT.is_symlink(),'Refusing prior root')
 ROOT.mkdir();E=ROOT/'evidence';E.mkdir()
 with (ROOT/'single-attempt.lock').open('x') as f:f.write(PIN+'\n')
 need(shutil.disk_usage(ROOT).free >= 24*1024**3,'Hosted disk budget requires 24GiB free, no cleanup')
 identities=verify_identities();save('identities.json',identities)
 need(not (SOURCE/'ExpoLyrics/node_modules').exists() and not (SOURCE/'ExpoLyrics/android').exists(),'Fresh dependency/native paths required')
 need(not (SOURCE/'ExpoLyrics/.loom').exists(),'Fresh materialization required')
 save('source.json',{'head':PIN,'trees':TREES,'tracked_source_manifest':output(['git','ls-tree','-rl',PIN],SOURCE),'fullapp':True,'benchmark':False})
 cg=cgroup()
 limit=int(cg['memory.max']) if cg.get('memory.max')!='max' else int(re.search(r'MemTotal:\s+(\d+)',Path('/proc/meminfo').read_text())[1])*1024
 current=int(cg.get('memory.current','0'))
 # Incremental envelope, includes native/linker/OS uncertainty, not an observed peak.
 required=(4096+768+128+128+512+128+3072+1024)*1024**2
 need(limit-current>=required,'Insufficient conservative hosted memory headroom')
 save('admission.json',{'cgroup':cg,'required_incremental_bytes':required,'free_disk_bytes':shutil.disk_usage(ROOT).free,'disk_budget_bytes':24*1024**3,'disk_parts_gib':{'source':1,'js_and_npm':4,'gradle':6,'rust_toolchain_registry_targets':5,'sdk_ndk_cmake':4,'native_dex_packaging_tmp_and_evidence':4}})
 jdk=Path(os.environ['JAVA_HOME']).resolve(strict=True)
 need((jdk/'bin/javac').is_file() and (jdk/'jmods/jdk.compiler.jmod').is_file(),'Full JDK required')
 before=tree_manifest(jdk);JDK_ROOT=jdk;JDK_INITIAL=before;save('jdk-before.json',before)
 need('javac 17.' in output([str(jdk/'bin/javac'),'-version']),'JDK17 required')
 paths={n:ROOT/n for n in ('home','tmp','npm-cache','cargo','rustup','gradle','android-user','sdk','cargo-target')}
 for p in paths.values():p.mkdir()
 ENV=unsigned_env(os.environ)
 for k in list(ENV):
  if k.startswith('EXPO_PUBLIC_') or k in ('JAVA_OPTS','GRADLE_OPTS','JDK_JAVA_OPTIONS','_JAVA_OPTIONS','JAVA_TOOL_OPTIONS','NODE_OPTIONS','KINESYNC_ISOLATED_LYRICS_LAB','KINESYNC_RENDERER'):ENV.pop(k,None)
 ENV.pop('KINESYNC_ISOLATED_LYRICS_LAB',None)
 ENV.update(HOME=str(paths['home']),TMPDIR=str(paths['tmp']),TMP=str(paths['tmp']),TEMP=str(paths['tmp']),
  npm_config_cache=str(paths['npm-cache']),CARGO_HOME=str(paths['cargo']),RUSTUP_HOME=str(paths['rustup']),
  GRADLE_USER_HOME=str(paths['gradle']),ANDROID_USER_HOME=str(paths['android-user']),ANDROID_HOME=str(paths['sdk']),ANDROID_SDK_ROOT=str(paths['sdk']),
  CARGO_TARGET_DIR=str(paths['cargo-target']),JAVA_HOME=str(jdk),CI='1',KINESYNC_RENDERER='loom',KINESYNC_ANDROID_RETAIN_OUTPUTS='1',
  CARGO_BUILD_JOBS='1',CMAKE_BUILD_PARALLEL_LEVEL='1',KINESYNC_NATIVE_JOB_POOL_SIZE='1',KINESYNC_NATIVE_POOL_VERIFIER=str(CONTROL/'verify-native-pools.py'),
  KINESYNC_NATIVE_POOL_DIAGNOSTIC_RUNNER=str(CONTROL/'retain-native-pool.py'),KINESYNC_NATIVE_POOL_DIAGNOSTICS=str(E/'native-pool'),
  KINESYNC_ANDROID_COMPILE_API='37',KINESYNC_ANDROID_COMPILE_TARGET='android-37.0',KINESYNC_ANDROID_COMPILE_JAR=str(paths['sdk']/'platforms/android-37.0/android.jar'),
  JAVA_TOOL_OPTIONS='-Djava.io.tmpdir='+str(paths['tmp']),JAVA_OPTS='-Xmx128m -XX:MaxMetaspaceSize=128m',
  ORG_GRADLE_PROJECT_org_gradle_java_installations_auto_download='false',
  PATH=str(jdk/'bin')+':'+str(paths['cargo']/'bin')+':'+os.environ['PATH'])
 # sdkmanager is an already installed hosted tool, package payloads use official repository checksums.
 sdkmanager=Path(os.environ['F2_SDKMANAGER']).resolve(strict=True)
 provenance=ROOT/'official-sdk-provenance';provenance.mkdir()
 catalog=ET.parse(official_download('repository2-3.xml',provenance))
 hosted_stage=provenance/'hosted';hosted_stage.mkdir()
 hosted_manager_manifest=verify_hosted_manager(sdkmanager,hosted_stage,catalog)
 licenses=Path(os.environ['F2_ORIGINAL_SDK'])/'licenses'
 need(licenses.is_dir() and not licenses.is_symlink(),'Hosted SDK licenses unavailable, do not auto-accept')
 need(all(p.is_file() and not p.is_symlink() for p in licenses.iterdir()),'Unexpected license entry')
 shutil.copytree(licenses,paths['sdk']/'licenses')
 run('sdk-provision',[str(sdkmanager),'--sdk_root='+str(paths['sdk']),'--install','platforms;android-37.0','build-tools;36.0.0','build-tools;37.0.0','ndk;27.1.12297006','cmake;3.22.1','cmake;3.30.5','cmdline-tools;19.0'])
 need(tree_manifest(sdkmanager.parent.parent)==hosted_manager_manifest,'Hosted manager payload mutated')
 launcher=paths['sdk']/'cmdline-tools/latest/bin/sdkmanager'
 launcher.parent.mkdir(parents=True)
 launcher.symlink_to('../../19.0/bin/sdkmanager')
 private_stage=provenance/'private';private_stage.mkdir()
 private_hermes_manifest=verify_private_hermes_sdk(catalog,paths['sdk'],private_stage)
 run('private-sdkmanager-version',[str(launcher),'--sdk_root='+str(paths['sdk']),'--version'])
 ENV['ANDROID_NDK_HOME']=str(paths['sdk']/'ndk/27.1.12297006')
 save('sdk-manifest.json',tree_manifest(paths['sdk']))
 run('rust-toolchain',['rustup','toolchain','install','1.97.0','--profile','minimal'])
 run('cargo-ndk',['cargo','+1.97.0','install','cargo-ndk','--version','4.1.2','--locked'])
 app=SOURCE/'ExpoLyrics'
 lock=json.loads((app/'package-lock.json').read_text())
 expected='sha512-w0U5o15rBvlm+Y8zz8q0mUJbviKmS5BMmzCDH/7oA5QNXfRj2HXw2ZiEh6/xEJPa8oSFblqKxSrmkEi3zfBgqg=='
 need(lock['packages']['node_modules/react-native-loom']['integrity']==expected,'Wrong Loom lock integrity')
 vendor=SOURCE/'vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz'
 need(sha(vendor)=='f0b5a90a68688e41aec1700baa3ff2468c6bbbe88181c04d5778bba9aa64271b','Vendor hash')
 need(output(['node','--version'],app)=='v24.21.0','Wrong Node version')
 need(output(['npm','--version'],app)=='11.19.0','Wrong npm version')
 run('npm-ci',['npm','ci','--ignore-scripts','--legacy-peer-deps=false','--strict-peer-deps','--no-audit','--no-fund'],app)
 run('rust',['bash','scripts/build-rust-lyrics-android.sh','x86_64'])
 run('prebuild',['node','node_modules/expo/bin/cli','prebuild','--platform','android','--no-install','--template','expo-template-bare-minimum@58.0.35','--skip-dependency-update','expo,react,react-native,expo-status-bar'],app)
 run('loom-validate',['node','node_modules/react-native-loom/bin/loom.js','validate'],app)
 run('loom-materialize',['node','node_modules/react-native-loom/bin/loom.js','materialize'],app)
 need((app/'node_modules/.loom/react-native/ReactAndroid').is_dir(),'Missing actual Loom materialization')
 save('materialization.json',{'vendor_sha256':sha(vendor),'lock_sha256':sha(app/'package-lock.json'),'loom_manifest':tree_manifest(app/'node_modules/.loom/react-native')})
 clean_source()
 # Keytool requires the alias argument. Receipts and child logs redact every signing value.
 key=ROOT/'signing.keystore'
 with key.open('xb') as f:f.write(base64.b64decode(os.environ['ANDROID_KEYSTORE_BASE64'],validate=True))
 gradle_env=dict(ENV,F2_KEYSTORE=str(key))
 run('signing-cert',[str(jdk/'bin/keytool'),'-exportcert','-keystore',str(key),'-storepass:env','ANDROID_KEYSTORE_PASSWORD','-alias',os.environ['ANDROID_KEY_ALIAS'],'-file',str(E/'signing-public.der')],signing_keys=('ANDROID_KEYSTORE_PASSWORD',))
 # Hermes does not honor the AGP SDK-download flag. Guard its actual Exec task.
 guard=ROOT/'hermes-sdk-guard.py'
 expected=ROOT/'hermes-sdk-expected.json'
 with expected.open('x') as f:json.dump(private_hermes_manifest,f)
 with guard.open('x') as f:
  f.write("import json,runpy\nfrom pathlib import Path\n"+
          "ns=runpy.run_path("+repr(str(Path(__file__).resolve()))+")\n"+
          "sdk=Path("+repr(str(paths['sdk']))+")\n"+
          "expected=json.loads(Path("+repr(str(expected))+").read_text())\n"+
          "for package,manifest in expected.items():\n"+
          " actual=json.loads(json.dumps(ns['tree_manifest'](sdk.joinpath(*package.split(';')))))\n"+
          " if actual!=manifest:raise SystemExit('Hermes private SDK payload changed')\n"+
          "launcher=sdk/'cmdline-tools/latest/bin/sdkmanager'\n"+
          "if launcher.resolve(strict=True)!=sdk/'cmdline-tools/19.0/bin/sdkmanager':raise SystemExit('Hermes launcher changed')\n")
 hermes_init=ROOT/'hermes-sdk-guard.gradle'
 with hermes_init.open('x') as f:
  f.write("gradle.beforeProject { p -> p.tasks.matching { it.name == 'installCMake' }.configureEach { t ->\n"+
          " t.doFirst {\n"+
          "  def expected = new File(System.getenv('ANDROID_SDK_ROOT'), 'cmake/3.30.5').absolutePath\n"+
          "  if (!t.hasProperty('onlyIfProvidedPathDoesNotExists') || t.onlyIfProvidedPathDoesNotExists.get() != expected) throw new GradleException('Unexpected Hermes CMake install guard')\n"+
          "  def result = new ProcessBuilder('python3', '-I', '-B', "+json.dumps(str(guard))+").inheritIO().start().waitFor()\n"+
          "  if (result != 0) throw new GradleException('Hermes SDK payload guard failed')\n"+
          " }\n} }\n")
 initargs=['--init-script',str(CONTROL/'resources.gradle'),'--init-script',str(CONTROL/'sdk-native.gradle'),'--init-script',str(hermes_init)]
 cmd=['./gradlew',*initargs,'--no-daemon','--stacktrace','--max-workers=1','-Dorg.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=768m -Djava.io.tmpdir='+str(paths['tmp']),
  '-Porg.gradle.java.installations.paths='+str(jdk),'-Porg.gradle.java.installations.auto-detect=false','-Porg.gradle.java.installations.auto-download=false',
  '-Pkotlin.compiler.execution.strategy=in-process','-Pkotlin.daemon.useFallbackStrategy=false','-Pandroid.builder.sdkDownload=false','-PreactNativeArchitectures=x86_64',':app:assembleDebug']
 need(shutil.disk_usage(ROOT).free>=8*1024**3,'Insufficient remaining disk before sole Gradle build')
 for package,manifest in private_hermes_manifest.items():
  need(tree_manifest(paths['sdk'].joinpath(*package.split(';')))==manifest,'Hermes SDK payload changed before Gradle')
 need(launcher.resolve(strict=True)==paths['sdk']/'cmdline-tools/19.0/bin/sdkmanager','Private launcher changed before Gradle')
 run('gradle',cmd,app/'android',env=gradle_env,signing_keys=('ANDROID_KEYSTORE_PASSWORD','ANDROID_KEY_ALIAS','ANDROID_KEY_PASSWORD'))
 apk=app/'android/app/build/outputs/apk/debug/app-debug.apk'
 with zipfile.ZipFile(apk) as z:
  names=z.namelist()
  need(z.testzip() is None,'APK ZIP corrupt')
  need('lib/x86_64/libkinesync_rust_lyrics.so' in names,'Missing Rust JNI')
  need('lib/x86_64/libreactnative.so' in names,'Missing React Native native library')
  need(not any(n.startswith('lib/') and not n.startswith('lib/x86_64/') for n in names),'Unexpected ABI')
 signer=str(paths['sdk']/'build-tools/37.0.0/apksigner')
 run('apk-signature',[signer,'verify','--verbose','--print-certs',str(apk)])
 need(sha(E/'signing-public.der') in (E/'apk-signature.log').read_text().lower(),'APK signer mismatch')
 need('F2_RESOURCE' in (E/'gradle.log').read_text(),'Missing effective-resource attestation')
 clean_source()
 shutil.copyfile(apk,E/'KineSync-f2-Loom-x86_64-development.apk')
 need(verify_identities()==identities,'Checkout or run identities changed')
 save('result.json',{'identities':identities,'status':'PASS_BUILD_AND_SIGNATURE_ONLY_RUNTIME_NOT_RUN','app_sha':PIN,'app_trees':TREES,'apk_sha256':sha(apk),'signer_sha256':sha(E/'signing-public.der'),'cgroup':cgroup(),'no_retry':True})
if __name__=='__main__':
 error=None
 try:main()
 except BaseException as exc:error=exc
 finally:
  if JDK_ROOT is not None:
   try:
    after=tree_manifest(JDK_ROOT);save('jdk-after.json',after);need(after==JDK_INITIAL,'JDK changed')
   except BaseException as exc:
    if error is None:error=exc
  if E is not None:
   save('terminal.json',{'status':'SUCCESS' if error is None else 'FAILED_NO_RETRY','error':None if error is None else type(error).__name__+': '+str(error),'controller_sha256':sha(Path(__file__)),'time':datetime.datetime.now(datetime.timezone.utc).isoformat(),'cgroup':cgroup()})
 if error is not None:raise error
