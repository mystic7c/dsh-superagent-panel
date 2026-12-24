"""Run against a trusted local ml-ebs checkout after mvn clean test. No repo changes."""
from pathlib import Path
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
here = Path(__file__).resolve().parent
adapter = here.parents[1] / 'adapters/ml-ebs'
reports = Path(sys.argv[1]).resolve() / 'ebs/ebs-server/target/surefire-reports'
props = ET.parse(next(reports.glob('TEST-*.xml')))
cp = props.find(".//property[@name='java.class.path']").get('value')
with tempfile.TemporaryDirectory() as d:
    runner = Path(d) / 'Runner.java'
    runner.write_text("""package panel.uat;
public class Runner {
    public static void main(String[] args) throws Exception {
        new LocalUatReadOnlyTest().confinesReadsUntilRollback();
        new LocalUatFilterTest().permitsSessionAndReadsOnly();
    }
}
""")
    subprocess.run(['javac','-proc:none','-cp',cp,'-d',d,str(runner), *map(str,here.glob('*.java')),
                    *map(str,adapter.glob('*.java'))],check=True)
    subprocess.run(['java','-cp',d+':'+cp,'panel.uat.Runner'],check=True,timeout=60)
