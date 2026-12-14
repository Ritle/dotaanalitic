"""Verify archived H3 training batches against the pinned request queue."""
import argparse
from dataclasses import dataclass
from datetime import datetime
import json
from pathlib import Path

from audit_h3_expansion import index
from plan_h3_bracket_requests import BRACKETS
from plan_h3_receipt_recovery import describe_batches, recovery_rows
from plan_h3_series_requests import EVENTS, rank_events
from review_h3_birmingham_1078322 import REPORT as BIRMINGHAM_PATH, add_observations, training_whole_series
from review_h3_birmingham_6725_batch import BUILD, LEAGUE
from review_h3_birmingham_build import archived_replay_url
from review_h3_blast6_6694 import verify_locator
from review_h3_dreamleague_validation_batch import capture
from review_h3_ewc_calibration_batch import load_receipts, required_clocks
from review_h3_first_batches import VERSIONS, audit_rows, review_batches, source_membership
from review_h3_late_pilot_builds import captured_header, read_pinned, require, save
from review_h3_wallachia7_6724 import EIGHTH, REPORT as QUEUE_PATH, training_context


QUEUE = (QUEUE_PATH, 'bae8a829df9f421f8fdbbd99f967931b2edee92125000ee1ab9dad49b8bbe29c')
BIRMINGHAM = (BIRMINGHAM_PATH, '0c8790f6aaf3b8d18201cff0be0a8e69c8acc152bf517bae4f22ac6a455945ab')
CACHE = Path('.tools/h3-birmingham-6725-follow-up')
REPORT = Path('docs/evidence/s3-04-h3-birmingham-6725-follow-up.json')
FIRST = (REPORT, '781557a0e9df5a32d6ed8e8691c18969e9d13ada03272b0d735f5d8f9ea5d2eb')
SECOND = (Path('docs/evidence/s3-04-h3-birmingham-6725-second.json'),
          '7b1dc84aa3d87990a5b49a4bdc60659d609d1b946517c0e0e92676d262df2070')
THIRD = (Path('docs/evidence/s3-04-h3-birmingham-6725-third.json'),
         '283961a50d7c367a334eef0e201afd9e30ae78de25d0d88540302495da80d788')
FOURTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-fourth.json'),
          '4078ce43827b6d72c5daf8cfd06082e22988cd2f969cb06ee7a3cc8b36aef462')
FIFTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-fifth.json'),
         'cf8d889505a0c38a3959a97aa2457022f8e9f002dd4651e385759435799dfc54')
BLAST6 = (Path('docs/evidence/s3-04-h3-blast6-6697-follow-up.json'),
          'cbd4e7921205b69ba448bc0ba9c753935c2ed3c9cde953b6e12858a51fa2ae4a')
BLAST6_SECOND = (Path('docs/evidence/s3-04-h3-blast6-6697-second.json'),
                 'f5f75ef33aaf9e5b8c281790d0fa05cbf1cafb3e8b70fbb51ffd750cd7d3ece8')
BLAST6_THIRD = (Path('docs/evidence/s3-04-h3-blast6-6697-third.json'),
                'dfaafda5cf585d7a695272cd5ce21294268828c1a162d5167051a1332956b512')
BLAST6_1061851 = (Path('docs/evidence/s3-04-h3-blast6-6697-1061851.json'),
                  '2fc5a8224aac82fb7bdd07140b0170ddf6a32caf5346e859bca1e821af27574b')
BLAST6_1062103 = (Path('docs/evidence/s3-04-h3-blast6-6697-1062103.json'),
                  'a7a8df9ac2fe19cda6d123a2ccd2e49a63a070ff24dbc54e4bfd187d2aa41124')
BLAST6_1061829 = (Path('docs/evidence/s3-04-h3-blast6-6697-1061829.json'),
                  '1ac4372dc9fee8281d7ed7dc650622bec811bbf8fe23e8e60ca618c623b623d5')
BIRMINGHAM_SEVENTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-seventh.json'),
                      'b99b7070d84eba54dd3cc8c1190075f8d2430a89896104436e74a79ea8da14a8')
BIRMINGHAM_EIGHTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-eighth.json'),
                     '92a7fdf14387cf351d70ea23e16130b29f9c27802742616be7d55fb3ac4e1d63')
BIRMINGHAM_1078096 = (Path('docs/evidence/s3-04-h3-birmingham-6725-1078096.json'),
                      'e9d82c072f1d00ae4c88285d7d7732e51b52a36bac7cb90e274c42d258402f7a')
SIXTH = (Path('docs/evidence/s3-04-h3-birmingham-6725-sixth.json'),
         'dc5a210d4b314e98bdd6728b8c1cb0dd7b8caecf9a92e54f1dad32a2b39836a0')
BIRMINGHAM_BO1 = (Path('docs/evidence/s3-04-h3-birmingham-6726-1079023.json'),
                  '3a0550e4f5e0778c6139c1a48a862706c0b9a1624065cdd0b16efefb23472306')
WALLACHIA_1072323 = (Path('docs/evidence/s3-04-h3-wallachia7-6719-1072323.json'),
                    'aaa39e0d0a0a4b01156180b3e8cc9078a20be2991d7fe23b8c1bbaf471846d8a')
WALLACHIA_1072323_SECOND = (Path('docs/evidence/s3-04-h3-wallachia7-6719-1072323-second.json'),
                           '1309f5281abbd00fe818e05177e8ef12dd268568c6e339c5317590d8db2a74dc')
WALLACHIA_1072323_THIRD = (Path('docs/evidence/s3-04-h3-wallachia7-6719-1072323-third.json'),
                          '39ca1092b15ec91e26659dfe56f9e83f6b5916fc3c792b2b45e60d555cf6c5c8')
DREAMLEAGUE28_COMPLETED = (Path('docs/evidence/s3-04-h3-dreamleague28-6717-1069583-second.json'),
                          '7ca6b30d3c828ad73bc77b72e5c44a2e36a02080054c3ac9f23fd980ce7b8612')
DREAMLEAGUE28_PROFILES = (
    ('6715', Path('docs/evidence/s3-04-h3-dreamleague28-6715.json'),
     '01aa8581075c2ba18566a27ed42ef3ac8bb819d18d88f7cc3403cab3dc4abce6'),
    ('6717', Path('docs/evidence/s3-04-h3-dreamleague28-6717.json'),
     'b9dd26f463537a14bc3873b0575aefd1bbeb1100915155e487b81fc3eabf35ee'),
)
TRAINING_VERSIONS = {**VERSIONS, '19099': {'6697': 183}, '19435': {'6719': 183}}
DREAMLEAGUE25_FILES = {
    'tracker-commits.json': 'aaad838c60f09aad26cdad1dbed64bf378e428536ef707b24e4afeaea690a856',
    'dotabuff-commits.json': 'd92a24072aa1298bda1cc8945fa2265d50f63276a1035f55c0cd59cfc76f8b53',
    'steam.inf': '8781c226fd38afe106893dac306502be07bc8951106cd55a1967a265f3e111b7',
    'pak01_dir.txt': 'bebd0d07a1daa5bf0c354d2abcdb7379ebaf7a8f63da9985fabad60e4cfb3848',
    'npc_heroes.txt': '15450f28bc90077d7fb96c78079f2ac0e3810bd70b7c9bced33b2fd07e2182f6',
}


@dataclass(frozen=True)
class DiscoveredClient:
    build: str
    stratz_version: int
    cache: Path
    tracker_revision: str
    dotabuff_revision: str
    files: dict[str, str]


DREAMLEAGUE25_CACHE = Path('.tools/h3-dreamleague25-950460')
DREAMLEAGUE25_CLIENT = DiscoveredClient(
    '6312', 178, DREAMLEAGUE25_CACHE, 'e352988c7b4b846053d1dccd5cf6248ff07aa2a8',
    '0181aee7278513e1598fc0ae5e50d477e3aeb825', DREAMLEAGUE25_FILES)
DREAMLEAGUE25_950460 = (Path('docs/evidence/s3-04-h3-dreamleague25-950460.json'),
                       '48df9cc60570c85f47dc0680ed8449c9019df6320781ba98ce945cd7cab0f837')
DREAMLEAGUE25_950462 = (Path('docs/evidence/s3-04-h3-dreamleague25-950462.json'),
                       '4f5139eebf92ae4040412e030c051e6abe249195dc5aef43d5d3a46c27eb40f2')
DREAMLEAGUE25_SECOND = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-next.json'),
                       '2b179a0168cb08a6b68b2ec84bf26bafd528a7c13e1e30f41e007daa34455982')
DREAMLEAGUE25_THIRD = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-third.json'),
                      'cc8b4bbfba4235e5d475b447ea5446b5c41d626e35f9504086bbca9534768651')
DREAMLEAGUE25_FOURTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-fourth.json'),
                       '0a6eefb78c72e21ab4d8797183d8a98b9b186f78b730aefe1be7b0c5daeee87a')
DREAMLEAGUE25_FIFTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-fifth.json'),
                      'c716c443699d18137800d764043e1783f5943ff44a17617633072bd92f886e21')
DREAMLEAGUE25_SIXTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-sixth.json'),
                      'c7cea5e5637b02e98a4115c207ac5f29f5401cc2171956cc1fa123a5a7e5798f')
DREAMLEAGUE25_SEVENTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-seventh.json'),
                        '38970912b1a3a7eed7bf8fc163dbd6ae9f0187f4d06b6158f300d81645ed8d07')
DREAMLEAGUE25_EIGHTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-eighth.json'),
                       '369d8b7a90395f0245d441c5174df6a7823d7cfc93ce0e5f47e287deef966e82')
DREAMLEAGUE25_NINTH = (Path('docs/evidence/s3-04-h3-dreamleague25-6312-ninth.json'),
                      'b1f565200c7d67be345a3400576400cf2b27a58e7a9cb90242d090778dbcf816')


@dataclass(frozen=True)
class Packet:
    plan: tuple[Path, str]
    series: tuple[str, ...]
    headers: int
    clocks: tuple[str, ...]
    cache: Path
    output: Path
    format: str
    older: tuple[tuple[Path, str], ...] = ()
    league: str = LEAGUE
    build: str | None = BUILD
    next_plan_key: str = 'nextBirminghamPlan'
    recovered_locators: tuple[tuple[str, str], ...] = ()
    extra_profiles: tuple[tuple[str, Path, str], ...] = ()
    discovered_client: DiscoveredClient | None = None


PACKETS = {
    'first': Packet(QUEUE, ('1078096', '1078098', '1078247'), 5, ('8739952615',), CACHE, REPORT,
                    'h3-birmingham-6725-follow-up-v1'),
    'second': Packet(FIRST, ('1078098', '1078246', '1078322'), 3, ('8739610783', '8740958775', '8741100481'),
                     Path('.tools/h3-birmingham-6725-second'),
                     SECOND[0],
                     'h3-birmingham-6725-second-v1'),
    'third': Packet(SECOND, ('1078246', '1078184', '1078249'), 2, ('8739958658', '8740113631', '8740635173'),
                    Path('.tools/h3-birmingham-6725-third'),
                    THIRD[0],
                    'h3-birmingham-6725-third-v1', older=(FIRST,)),
    'fourth': Packet(THIRD, ('1078321', '1078249', '1078246'), 3, ('8739662427', '8741190380'),
                     Path('.tools/h3-birmingham-6725-fourth'),
                     FOURTH[0],
                     'h3-birmingham-6725-fourth-v1', older=(FIRST, SECOND)),
    'fifth': Packet(FOURTH, ('1078249', '1078175', '1078246'), 3, ('8739563995', '8740872359', '8740943610'),
                    Path('.tools/h3-birmingham-6725-fifth'),
                    FIFTH[0],
                    'h3-birmingham-6725-fifth-v1', older=(FIRST, SECOND, THIRD)),
    'blast6': Packet(FIFTH, ('1061833', '1061851', '1061902'), 5, ('8678301907', '8678680298'),
                     Path('.tools/h3-blast6-6697-follow-up'),
                     BLAST6[0],
                     'h3-blast6-6697-follow-up-v1', older=(FIRST, SECOND, THIRD, FOURTH),
                     league='19099', build='6697', next_plan_key='nextBlast6Plan'),
    'blast6-second': Packet(BLAST6, ('1061851', '1061871', '1061873'), 3, ('8678464003', '8679012467'),
                            Path('.tools/h3-blast6-6697-second'),
                            BLAST6_SECOND[0],
                            'h3-blast6-6697-second-v1', older=(FIRST, SECOND, THIRD, FOURTH, FIFTH),
                            league='19099', build='6697', next_plan_key='nextBlast6Plan'),
    'sixth': Packet(BLAST6_SECOND, ('1078246', '1078175', '1078249'), 2,
                    ('8739851105', '8740037628', '8740634695', '8740834081'),
                    Path('.tools/h3-birmingham-6725-sixth'),
                    SIXTH[0],
                    'h3-birmingham-6725-sixth-v1', older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6)),
    '6726-bo1': Packet(SIXTH, ('1079023',), 2, ('8741845660',),
                       Path('.tools/h3-birmingham-6726-1079023'),
                       BIRMINGHAM_BO1[0],
                       'h3-birmingham-6726-1079023-v1',
                       older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND), build='6726'),
    'wallachia7-1072323': Packet(
        BIRMINGHAM_BO1, ('1072323',), 1, ('8719863795',),
        Path('.tools/h3-wallachia7-6719-1072323'),
        WALLACHIA_1072323[0],
        'h3-wallachia7-6719-1072323-v1', older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND, SIXTH),
        league='19435', build='6719', next_plan_key='nextWallachiaPlan'),
    'wallachia7-1072323-second': Packet(
        WALLACHIA_1072323, ('1072323',), 1, ('8719172949',),
        Path('.tools/h3-wallachia7-6719-1072323-next'),
        WALLACHIA_1072323_SECOND[0],
        'h3-wallachia7-6719-1072323-second-v1',
        older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND, SIXTH, BIRMINGHAM_BO1),
        league='19435', build='6719', next_plan_key='nextWallachiaPlan',
        recovered_locators=(('8719172949', 'bc7f22f59f551587a44e836c1108677f8a3eb7e73439708015b00b69cfca0e14'),)),
    'wallachia7-1072323-third': Packet(
        WALLACHIA_1072323_SECOND, ('1072323',), 1, ('8719115659',),
        Path('.tools/h3-wallachia7-6719-1072323-third'),
        WALLACHIA_1072323_THIRD[0],
        'h3-wallachia7-6719-1072323-third-v1',
        older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND, SIXTH,
               BIRMINGHAM_BO1, WALLACHIA_1072323),
        league='19435', build='6719', next_plan_key='nextWallachiaPlan',
        recovered_locators=(('8719115659', '93f2e9731c6b2a1defc6736652bf9f003cfc26c7e49fc1aca3dae18e1d472c26'),)),
    'dreamleague28-first': Packet(
        WALLACHIA_1072323_THIRD, ('1066167', '1068145', '1068197'), 10,
        ('8696116685', '8696488308', '8700062110', '8704994010'),
        Path('.tools/h3-dreamleague28-first'), Path('docs/evidence/s3-04-h3-dreamleague28-first.json'),
        'h3-dreamleague28-first-v1',
        older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND, SIXTH,
               BIRMINGHAM_BO1, WALLACHIA_1072323, WALLACHIA_1072323_SECOND),
        league='19269', build=None, next_plan_key='nextDreamLeague28Plan'),
    'blast6-third': Packet(
        DREAMLEAGUE28_COMPLETED, ('1061851', '1061871', '1061873'), 3, ('8678634168', '8678833793', '8678990124'),
        Path('.tools/h3-blast6-6697-third'), BLAST6_THIRD[0],
        'h3-blast6-6697-third-v1',
        older=(FIRST, SECOND, THIRD, FOURTH, FIFTH, BLAST6, BLAST6_SECOND, SIXTH,
               BIRMINGHAM_BO1, WALLACHIA_1072323, WALLACHIA_1072323_SECOND, WALLACHIA_1072323_THIRD,
               (Path('docs/evidence/s3-04-h3-dreamleague28-first.json'),
                '4d64f731205152a9be979f3506221a79eb61943a1a4d232a65779916005dc1af'),
               (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145.json'),
                '4dbd8b3143c35eee29a48d720f09ed827fd5f733b66e5eae79b9dba7c9474615'),
               (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1068145-second.json'),
                '000bf29e95dd229d3a62caeecce8893bd8f1758ae205e234fec9e8fb5bfe7bf9'),
               (Path('docs/evidence/s3-04-h3-dreamleague28-6715-1069489.json'),
                '436fd16be30bd77af130b207cb1846502dfb520aa62e71e34d9b4891c664cfb0'),
               (Path('docs/evidence/s3-04-h3-dreamleague28-6717-1069583.json'),
                'a0c9c4c717af68b25ca7f6f72360a323e1b3e125aae378622ddd41e3cab562c1')),
        league='19099', build='6697', next_plan_key='nextBlast6Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
        recovered_locators=(
            ('8678634168', 'b078fa43042f9125ef712bbbc0693477c13b960020290db61f5a8db7134f3bf5'),
            ('8678833793', 'f79fe4a01a80d21911b2027c4d0e0abd911580d3b08e27e53a2eb9d7829f2732'),
            ('8678990124', '7f7b4b9527359a44ebd4039ec71d075e993e209653675e0819cb142db1d0e261'))),
}
PACKETS['blast6-1061851'] = Packet(
    BLAST6_THIRD, ('1061851',), 1, ('8678410902',),
    Path('.tools/h3-blast6-6697-1061851-next'), BLAST6_1061851[0],
    'h3-blast6-6697-1061851-v1', older=(*PACKETS['blast6-third'].older, DREAMLEAGUE28_COMPLETED),
    league='19099', build='6697', next_plan_key='nextBlast6Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(('8678410902', '78573edee3fd52bd68ff2c67e90ddb132fa664d73adae0b24b358ffbacbf682b'),))
PACKETS['blast6-1062103'] = Packet(
    BLAST6_1061851, ('1062103',), 3, ('8678352653',),
    Path('.tools/h3-blast6-6697-1062103'), BLAST6_1062103[0],
    'h3-blast6-6697-1062103-v1', older=(*PACKETS['blast6-1061851'].older, BLAST6_THIRD),
    league='19099', build='6697', next_plan_key='nextBlast6Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(
        ('8678352653', '542b2809dadf54a2e96d77500bae431153363b15b7d887278559f7440fa59530'),
        ('8679911370', '1015aba4579eba68308da8c6f290e51e6caa11be525ee767510a54ea824c5d26'),
        ('8680063852', '4ec798befbcbd79862d8a21eeffc72c933fb789ecff7aa7ae7e719dde3570e2f')))
PACKETS['blast6-1061829'] = Packet(
    BLAST6_1062103, ('1061829',), 2, ('8678580370',),
    Path('.tools/h3-blast6-6697-1061829'), BLAST6_1061829[0],
    'h3-blast6-6697-1061829-v1', older=(*PACKETS['blast6-1062103'].older, BLAST6_1061851),
    league='19099', build='6697', next_plan_key='nextBlast6Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(
        ('8678580370', '4816eb18a244fba676bd614998b9b5b21de70107935e144868e031690092e373'),
        ('8678917696', '20ecb9fbd920345e4eafb24b255ca17487b97b4bab769493e9ad16f2c1b9c2d3')))
PACKETS['seventh'] = Packet(
    BLAST6_1061829, ('1078249', '1078246', '1078321'), 3, ('8739611060', '8739952710', '8741100540'),
    Path('.tools/h3-birmingham-6725-seventh'), BIRMINGHAM_SEVENTH[0],
    'h3-birmingham-6725-seventh-v1', older=(*PACKETS['blast6-1061829'].older, BLAST6_1062103),
    extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(
        ('8739611060', '4d7ef52935556e6447f261c772c19a7bc1b21edf5e16aaa86c44d1fd62adae1d'),
        ('8739952710', 'f550298f2d7866c8eba9d50ec4bdd0b3942a0054358e80321abd5e1f75bfc6bb'),
        ('8741100540', 'd6b38093a060af6e125dbec149225efa6a6ed271d2be0989c02ea5a87153a58c')))
PACKETS['eighth'] = Packet(
    BIRMINGHAM_SEVENTH, ('1078248', '1078249', '1078321'), 4, ('8739322940', '8739395303', '8740872334'),
    Path('.tools/h3-birmingham-6725-eighth'), BIRMINGHAM_EIGHTH[0],
    'h3-birmingham-6725-eighth-v1', older=(*PACKETS['seventh'].older, BLAST6_1061829),
    extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(
        ('8739322940', '115cbe510c1fa727351644244bd1c89499c6da7a5efc36ab1f3e6666ef1ceb4d'),
        ('8739395303', '9bc40f98d6d51f965b80fbce8040228127062b104a1cb8df19951258efb5fa73'),
        ('8740872334', '96eb592ceba8eceaa08e29ae096460700f19b54a793248cb9dc32e03bdde9100'),
        ('8741192577', '921e57072fe2bb59c8cabc5a9ba96c7af6e000792ee8302e6610a1b94d049245')))
PACKETS['birmingham-1078096'] = Packet(
    BIRMINGHAM_EIGHTH, ('1078096',), 2, ('8740093861', '8740094561'),
    Path('.tools/h3-birmingham-6725-1078096-next'), BIRMINGHAM_1078096[0],
    'h3-birmingham-6725-1078096-v1', older=(*PACKETS['eighth'].older, BIRMINGHAM_SEVENTH),
    extra_profiles=DREAMLEAGUE28_PROFILES,
    recovered_locators=(
        ('8740093861', 'a5153a4f170a7442e6271ad4045477680e5888b2cc58cb8182b3895c6d6b05e7'),
        ('8740094561', '85ca4e2ba1c4f8bbcbddbc0fd8a2d0a4d4f1bc7d03d80e63d5118cc9fc2a238e')))
PACKETS['dreamleague25-950460'] = Packet(
    BIRMINGHAM_1078096, ('950460',), 3, ('8176853920',),
    DREAMLEAGUE25_CACHE, DREAMLEAGUE25_950460[0],
    'h3-dreamleague25-950460-v1', older=(*PACKETS['birmingham-1078096'].older, BIRMINGHAM_EIGHTH),
    league='17765', build=None, next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8176853920', '3b704575a19ff7187089b34a5c390c3aaaf193592c60bc96973feb13aa5a0349'),
        ('8178198896', 'c3baa9d0ee9ce6ec97c19bc36e1cb409bc35d608a6500bb6e289e7210c3dd59f'),
        ('8178287873', '5e4b75b78ecd12a54346144a0371269b9f5be43dbffeed2f28d6b6965b373691')))
PACKETS['dreamleague25-950462'] = Packet(
    DREAMLEAGUE25_950460, ('950462',), 3, ('8176568607',),
    Path('.tools/h3-dreamleague25-950462'), DREAMLEAGUE25_950462[0],
    'h3-dreamleague25-950462-v1', older=(*PACKETS['dreamleague25-950460'].older, BIRMINGHAM_1078096),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8176568607', '59a1e2a57e5cfb6593b183625c47c0dc6dbc26c8abbffe6325cfe8e3e4a84ce1'),
        ('8178209050', 'e1bccb16fb7583d58771c96478aabc2b70fa38978a3697dce8768b7f60a975da'),
        ('8178293395', '61f4cc702c617ef39558ef55e1975e615119380e09d943547d10a9148c20a357')))
PACKETS['dreamleague25-6312-next'] = Packet(
    DREAMLEAGUE25_950462, ('950777', '950465', '950661'), 8, ('8177098226', '8177857062', '8178198896'),
    Path('.tools/h3-dreamleague25-6312-next'), DREAMLEAGUE25_SECOND[0],
    'h3-dreamleague25-6312-next-v1', older=(*PACKETS['dreamleague25-950462'].older, DREAMLEAGUE25_950460),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8177098226', '69368447dd846104cefb021cf62002c7a02d537eb9510bbf3b05d91396f196d6'),
        ('8177857062', '6acf0b17f7a3d71343db18f8eb5287c19df1ea632f43fe47fcea189be65a9074'),
        ('8178223689', '1b055960c42359ce2b65e07ba030d6c8a1f146c3501acfdf0bf5851502811883'),
        ('8178331701', '2ba45c4f7180cf351eed1e46438b7f93899a009c68a5f1989878cc8507fc360f'),
        ('8179129689', 'eb28158f2eb35dd67fa5eb12db5dcf426946f195149b5a649e96b0658a246e2c'),
        ('8179201399', '0070d278b4eda5130a3528fd441478f866c48d71ba2e19a035cd7dc50bf576a8'),
        ('8179735864', 'a1c9128b0d3dbeb12d1f7d68dad24de4f9c89baccc11efb2ce2b1b000dd3e062'),
        ('8179825453', 'b8ac856ed6f9ecb4191c4f46ad4f496b0f819205aa79f3f05f9272b91d57d0a5')))
PACKETS['dreamleague25-6312-third'] = Packet(
    DREAMLEAGUE25_SECOND, ('950465', '951246', '950739'), 3, ('8178209050',),
    Path('.tools/h3-dreamleague25-6312-third'), DREAMLEAGUE25_THIRD[0],
    'h3-dreamleague25-6312-third-v1', older=(*PACKETS['dreamleague25-6312-next'].older, DREAMLEAGUE25_950462),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8179557618', 'cc1a24f16671dc596b1c665a8b890332953886e2390b55cc91531b15e4fc57e9'),
        ('8179680428', 'b457f3215eba48ad0307ccee6c3b66272f3d2b72c32b8f9ca9fe48f6cfbd9d69'),
        ('8182543107', '7ad70d7c0423ecd3bb0adf40d23193cb7df133ede1ae7fd9b7b3840088b66923')))
PACKETS['dreamleague25-6312-fourth'] = Packet(
    DREAMLEAGUE25_THIRD, ('950658', '950697', '950690'), 6, ('8178287873', '8178293395'),
    Path('.tools/h3-dreamleague25-6312-fourth'), DREAMLEAGUE25_FOURTH[0],
    'h3-dreamleague25-6312-fourth-v1', older=(*PACKETS['dreamleague25-6312-third'].older, DREAMLEAGUE25_SECOND),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8179125294', '43cb69bd3bb057d2d1b9bb51c61250caa34fb6c31e6ef99bada9a16ed401e62e'),
        ('8179198444', 'f25c37a650cc1ecb63023e31968d04d0bffa61a02e1f72d1304d097831018adf'),
        ('8179295960', '2e1149fac27031b35015d33ef989bfea2608b9753d4391c09d498baa250c219d'),
        ('8179315610', '3c37c46ef88b4c0db5e20160b08792a6a41c43c70c43c0b8154c6989d990b1c6'),
        ('8179388679', '3eb64e8bf7abdcf7dcee77a4866b0f70019fe8fa43247a066aefda09873b85be'),
        ('8179426172', '776ce02e8fc4e4a7ca8d779614288a6291a9df7c4e0ca5eb41493cfc80fb6a02')))
PACKETS['dreamleague25-6312-fifth'] = Packet(
    DREAMLEAGUE25_FOURTH, ('950696', '950734', '950781'), 6, ('8179426172', '8179680428'),
    Path('.tools/h3-dreamleague25-6312-fifth'), DREAMLEAGUE25_FIFTH[0],
    'h3-dreamleague25-6312-fifth-v1', older=(*PACKETS['dreamleague25-6312-fourth'].older, DREAMLEAGUE25_THIRD),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8179312828', '1c47d205576c799827652c88815e1f3c82ea8657aa907e2653cb30d7ccd76bb8'),
        ('8179420583', '6544f68279033d419700d869245b7e22eba5ea4a02598ce311aee47392b157ee'),
        ('8179526188', 'b3f51e20d149cd1ddea7886d8c8766ea709523514393f702d6ceb49b119420c3'),
        ('8179644342', '402537f94dc9a0688f9265f8c5072798a5b1cb1cef43a70dcb90e5e70f3d65d1'),
        ('8179754432', '80613df77a8d5d0640b1e6af5f3feacd3e09f849f0b748907abba4aa5d6a71a5'),
        ('8179852572', 'f24c2cffd91a96eea0e305546ca1c9e0f9c2a11c4f1ba1245d17b88c164447f8')))
PACKETS['dreamleague25-6312-sixth'] = Packet(
    DREAMLEAGUE25_FIFTH, ('950804', '950465', '950508'), 5, ('8177872455', '8179312828'),
    Path('.tools/h3-dreamleague25-6312-sixth'), DREAMLEAGUE25_SIXTH[0],
    'h3-dreamleague25-6312-sixth-v1', older=(*PACKETS['dreamleague25-6312-fifth'].older, DREAMLEAGUE25_FOURTH),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8177872455', '04d54aace4062cbdd4f2c965a42ce5940d2a66c1ec45bea119072ee46dc3e87b'),
        ('8178427331', '8107957ff5622a125f8f57a332d2df195232059d7a07ae42d0d17ea24427e4df'),
        ('8178521185', '20b5093e1893249868d5b63bfe7e362db335c74f218c8731254b610272dc62a3'),
        ('8179820296', 'dd2657d07925902558f26a452c70e43fc335243ef02e239963f3b70ccb8de068'),
        ('8179905694', 'fe2d30f2f273014bb1f7d1e16ae6208a1f49048d2f68fa1e0e496bb74b9a2a1d')))
PACKETS['dreamleague25-6312-seventh'] = Packet(
    DREAMLEAGUE25_SIXTH, ('950706', '950463', '950657'), 7, ('8176972698',),
    Path('.tools/h3-dreamleague25-6312-seventh'), DREAMLEAGUE25_SEVENTH[0],
    'h3-dreamleague25-6312-seventh-v1', older=(*PACKETS['dreamleague25-6312-sixth'].older, DREAMLEAGUE25_FIFTH),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8176972698', 'fbcc5732add7e49cd25c53b81a38ed457d80ea725fa5b04393eb4091ce93c594'),
        ('8178217730', 'ab39a33478426284def5e8acc258eb42e02fb169f4c1b69bf50fc999a0ca71c6'),
        ('8178336438', 'f7d43cd40aafab8daee535c410559ad0d1444b100987bcae8af4a4a49ab26c3a'),
        ('8179123839', '2fdb5f7403ed123ece6e562f98042c58fa4121e5d89615b399fbb2231d286d8d'),
        ('8179191377', '0d6e1880445246c4c80fac5e15b820d1c5a13ba106a4fc476edcf026245f4693'),
        ('8179356848', '3bcb7938611e36eb707d572327f4638a44264f7f79c19051099ceb42f191ecd6'),
        ('8179504218', '06789aac451fc7629edcae8ca29bb0756fddd857010ad3ea3dced937647e4523')))
PACKETS['dreamleague25-6312-eighth'] = Packet(
    DREAMLEAGUE25_SEVENTH, ('950497', '951013', '950506'), 8, ('8176324556', '8177795770', '8178396014'),
    Path('.tools/h3-dreamleague25-6312-eighth'), DREAMLEAGUE25_EIGHTH[0],
    'h3-dreamleague25-6312-eighth-v1', older=(*PACKETS['dreamleague25-6312-seventh'].older, DREAMLEAGUE25_SIXTH),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8176324556', '1397bfda1477c9596ef97ce7b9e8a5e08fe402b8999edfe941ef4dbc28cdfdc8'),
        ('8177795770', 'ccac5eaaca5aeeceeb32bed6e8672df449c08633d690579524e2b6941a13f334'),
        ('8178396014', '562319347cae76ebaafd197dfcda7e7b71e9331a2bb13d065a0326a52ef7823c'),
        ('8178416582', 'ca887b1ea1b936dbd9d0b63019084655fc7e6a0368d5f9685cbbe20115fdcbf0'),
        ('8178495419', '25e89abdc3260f91da0b3c42e67651b94547e6db137cf5e4a32df54e58f1e65a'),
        ('8178503846', '8f52dbaf83d113fe4eacc96be53883a64360f02b9d593631d6a7d2625280f771'),
        ('8181185346', '958174f38592c0159ef02f0b419fd487a6aadbaffecc7bca4c834b69e1793893'),
        ('8181273873', 'a9aaa412938cdae76cf7a9f3736c97bf807db879f433fdbd542a8636cbf5f537')))
PACKETS['dreamleague25-6312-ninth'] = Packet(
    DREAMLEAGUE25_EIGHTH, ('950780', '950754', '950662'), 7, ('8176544132', '8179420583'),
    Path('.tools/h3-dreamleague25-6312-ninth'), DREAMLEAGUE25_NINTH[0],
    'h3-dreamleague25-6312-ninth-v1', older=(*PACKETS['dreamleague25-6312-eighth'].older, DREAMLEAGUE25_SEVENTH),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8176544132', 'f6a158420c6ba674e487ed228fc08f07a1527f9cd07698c1402ecdf22175b991'),
        ('8179129826', '941d77c63e9fb90d7e1ac58093d6d6f7963963df07b69367165a9b9ed992bfff'),
        ('8179215784', '3184df80e3f8d7fa9ff65785e7e446c4c63f97d916936634d11e762fdbd321fc'),
        ('8179632650', 'fc173e147d0554d7c8eea0c2d8c62737e95e9f45644a015633441de184467f4b'),
        ('8179727963', 'a136d97cc74684d310764b07095fc2ea90d6e79ae8d86b8b649e477bc36c2f76'),
        ('8179747680', 'f50e22d65184bc6775bc55f2c9e489a75ad746a0db045ad89337b714cdf430a4'),
        ('8179818758', '12cd8bceb5c020dc6a1475c640cb5099d60f0d01d2de3a1637ba0546d76fa2f1')))
PACKETS['dreamleague25-6312-tenth'] = Packet(
    DREAMLEAGUE25_NINTH, ('950735',), 3, ('8177993088',),
    Path('.tools/h3-dreamleague25-6312-tenth'), Path('docs/evidence/s3-04-h3-dreamleague25-6312-tenth.json'),
    'h3-dreamleague25-6312-tenth-v1', older=(*PACKETS['dreamleague25-6312-ninth'].older, DREAMLEAGUE25_EIGHTH),
    league='17765', build='6312', next_plan_key='nextDreamLeague25Plan', extra_profiles=DREAMLEAGUE28_PROFILES,
    discovered_client=DREAMLEAGUE25_CLIENT,
    recovered_locators=(
        ('8177993088', 'a5e668d0410c573c56c6bd899c9d257bb9ea7116bd0e128b73a7cc40b8ebed4b'),
        ('8179529448', 'f56c4f0934c13a0a3fd6838dc3490cac729e7a9229408a4c72047d48503680af'),
        ('8179639324', '1c515bf5587d8f969bd488c88a80d60ff3f21e413015108a196d068b7bffabe2')))


def training_events(state, rows, builds, clocks, profiles):
    ready = {mid for mid, row in rows.items() if row['complete']}
    return rank_events(dict(maps=state['targets']), read_pinned(*EVENTS), state['sources'], builds, clocks, ready,
                       state['membership'], windows=('train',), verified_client_profiles=profiles)


def review(mode, root, packet=PACKETS['first'], *, retry_transport=False):
    state, builds, clocks, profiles, _ = training_context()
    sources = state['sources']
    maps = index(sources['history']['maps'])
    frozen = read_pinned(*packet.plan)
    require(state['sourcePinsSha256'] == frozen['sourcePinsSha256'], 'Training corpus changed')
    league, build = packet.league, packet.build
    planned, = [b for b in frozen['trainingBatches'] if b['leagueId'] == league and b['buildHypothesis'] == build]
    inputs = {**frozen['inputs'], packet.plan[0].as_posix(): packet.plan[1]}
    if packet.extra_profiles:
        from review_h3_dreamleague28_6715 import PROFILES, load_profile

        for extra_build, path, digest in packet.extra_profiles:
            require(extra_build not in profiles and inputs.get(path.as_posix()) == digest, 'Training profile chain changed')
            extra = read_pinned(path, digest)
            client, profiles[extra_build] = load_profile(sources, PROFILES[extra_build])
            require(extra['sourcePinsSha256'] == state['sourcePinsSha256'] and client == extra['client'],
                    'Previously verified client profile changed')
    if packet.plan != QUEUE:
        for pin in packet.older:
            prior = read_pinned(*pin)
            require(prior['sourcePinsSha256'] == state['sourcePinsSha256']
                    and inputs.get(pin[0].as_posix()) == pin[1], 'Training observation chain changed')
            add_observations(prior, builds, clocks)
        add_observations(frozen, builds, clocks)
        last = frozen
        next_plan = frozen.get(packet.next_plan_key)
        if next_plan is None:
            _, rows = audit_rows(sources, builds, clocks, verified_client_profiles=profiles)
            require(training_whole_series(state, rows) == last['trainingWholeSeries']['after'],
                    'Training coverage baseline changed')
            next_plan, = [event for event in training_events(state, rows, builds, clocks, profiles)
                          if event['providerLeagueId'] == league]
        prior_batch, = [b for b in next_plan['batches'] if b['buildHypothesis'] == build]
        groups = prior_batch['batch']
    else:
        prior, last = (read_pinned(*pin) for pin in (BIRMINGHAM, EIGHTH))
        require(prior['sourcePinsSha256'] == state['sourcePinsSha256'], 'Birmingham corpus changed')
        groups = [prior['nextBirmingham']['seriesPlans'][key] for key in planned['series']]
        inputs[BIRMINGHAM[0].as_posix()] = BIRMINGHAM[1]
    if tuple(json.loads(key)[1] for key in planned['series']) != packet.series:
        groups = [group for group in groups if json.loads(group['series'])[1] in packet.series]
        selected_headers = {mid for group in groups for mid in group['newHeaderIds']}
        selected_clocks = {mid for group in groups for mid in group['historyToVerify'].values()}
        planned = {**planned, 'series': [group['series'] for group in groups],
                   'headerIds': [mid for mid in planned['headerIds'] if mid in selected_headers],
                   'plannedClockIds': [mid for mid in planned['plannedClockIds'] if mid in selected_clocks],
                   'missingHeaderReceipts': [mid for mid in planned['missingHeaderReceipts'] if mid in selected_headers]}
    header_ids = planned['headerIds']
    recovered = dict(packet.recovered_locators)
    require(planned['window'] == 'train' and tuple(json.loads(key)[1] for key in planned['series']) == packet.series
            and len(header_ids) == len(set(header_ids)) == packet.headers
            and set(planned['missingHeaderReceipts']) == recovered.keys()
            and tuple(planned['plannedClockIds']) == packet.clocks, 'Training request budget changed')
    require({mid for group in groups for mid in group['newHeaderIds']} == set(header_ids)
            and {mid for group in groups for mid in group['historyToVerify'].values()} == set(packet.clocks)
            and [group['series'] for group in groups] == planned['series']
            and all(group['targets'] == state['membership'][group['series']]['sourceMapIds']
                    and state['membership'][group['series']]['status'] == 'complete_map_list'
                    for group in groups), 'Training target membership or request plan changed')
    batch = dict(buildHypothesis=build, batch=groups, headerIds=header_ids, clockIds=list(packet.clocks))
    valve = read_pinned(*BRACKETS)[league]
    locators = {mid: archived_replay_url(maps[mid], int(league), archive_root=root)
                for mid in header_ids if mid not in recovered}
    locator_evidence = {}
    if recovered:
        archive = read_pinned(valve['file'], valve['sha256'])
        require(valve['status'] == 200 and str(archive['info']['league_id']) == league, 'Unexpected Valve archive')
        target_membership = {mid: state['membership'][g['series']] for g in groups for mid in g['targets']}
        for mid, digest in recovered.items():
            path = packet.cache / f'opendota-{mid}.json'
            donor = maps[mid]
            locators[mid] = verify_locator(donor, read_pinned(path, digest), league=league)
            sid = donor['seriesId']
            members = {m['matchId'] for m in maps.values() if m['seriesId'] == sid}
            membership = source_membership(archive, members, sid, check_score=True)
            if mid in target_membership:
                require(membership == target_membership[mid], 'Unverified target series')
            else:
                require(sid not in packet.series and membership['status'] == 'complete_map_list',
                        'Unverified source series')
            locator_evidence[mid] = dict(path=path.as_posix(), sha256=digest, corpusSha256=donor['receiptSha256'],
                                         valveMembership=membership)
    if mode == 'capture':
        capture(maps, locators, packet.cache, retry_transport=retry_transport)
    receipts, hashes = {}, {}
    load_receipts(packet.cache, header_ids, receipts, hashes)
    client = None
    archive_client = packet.discovered_client
    if archive_client:
        from review_h3_dreamleague_6791 import read_archived_profile

        observed_build = archive_client.build
        require(build is None or build == observed_build, 'Archived client does not match the planned build')
        if build is None:
            require(all(captured_header(mid, maps[mid], receipts[mid])['serverBuild'] == observed_build
                        for mid in header_ids), 'Unexpected replay build in the selected discovery packet')
        client, profiles[observed_build] = read_archived_profile(
            sources, build=observed_build, cache=archive_client.cache, hashes=archive_client.files,
            tracker_revision=archive_client.tracker_revision, dotabuff_revision=archive_client.dotabuff_revision)
        if build is not None:
            require(frozen['client'] == client and frozen['clientSourceFiles'] == archive_client.files,
                    'Previously verified client profile changed')
        last_archive_us = max(int(datetime.fromisoformat(client[field]).timestamp()) * 10**6
                              for field in ('steamTrackingCommitAt', 'dotabuffCommitAt'))
        require(all(last_archive_us < int(maps[mid]['startedAtUs']) for mid in header_ids),
                'Archived hero resource postdates a map')
        batch['buildHypothesis'] = observed_build
        versions = {observed_build: archive_client.stratz_version}
    else:
        versions = {} if build is None else TRAINING_VERSIONS[league]
    needed = required_clocks(batch, sources, maps, locators, receipts, builds, clocks,
                             verified_client_profiles=profiles)
    if mode in ('capture', 'clocks'):
        return needed
    require({path.stem for path in packet.cache.glob('stratz-*.json')} == {'stratz-' + mid for mid in needed},
            'Unexpected STRATZ receipt')
    load_receipts(packet.cache, ('stratz-' + mid for mid in needed), receipts, hashes)

    baseline = {window: value['after'] for window, value in last['windows'].items()}
    origins = {mid: dict(url=url, sourceSha256=maps[mid]['receiptSha256']) for mid, url in locators.items()}
    event = dict(providerLeagueId=league, window='train', batches=[batch])
    report, before, after = review_batches(
        dict(events=[event], sourcePinsSha256=state['sourcePinsSha256']), receipts, sources, builds, clocks,
        origins, [valve], baseline, inputs,
        report_format=packet.format, check_score=True, versions={league: versions},
        verified_client_profiles=profiles, include_build_discovery=build is None)
    for group in report['targetSeries']:
        require(group['valveMembership'] == state['membership'][group['seriesKey']], 'Training series changed')
    initial = training_whole_series(state, before)
    require(initial == frozen['trainingWholeSeries']['after'], 'Training coverage baseline changed')
    require(all(after[mid]['window'] == 'train' for mid in report['newlyCoveredMaps']),
            'Unexpected gain outside training')

    events = training_events(state, after, builds, clocks, profiles)
    recovery = recovery_rows(events, maps, [], root)
    report.update(trainingWholeSeries=dict(before=initial, after=training_whole_series(state, after)),
                  requestPlan=planned, replayRequests=len(header_ids), stratzRequests=len(needed), receiptSha256=hashes,
                  trainingBatches=describe_batches(events, recovery))
    report[packet.next_plan_key] = next(e for e in events if e['providerLeagueId'] == league)
    if locator_evidence:
        report['recoveredLocators'] = locator_evidence
    if archive_client:
        report['client'] = client
        report['clientSourceFiles'] = archive_client.files
    if batch['buildHypothesis'] is None:
        report['sameBuildClockCandidates'] = {
            mid: donor for group in groups for mid, donor in group['historyToVerify'].items()
            if not after[mid]['complete'] and builds.get(mid) is not None and builds[mid] == builds.get(donor)}
    if mode == 'write':
        save(packet.output, report)
    else:
        require(report == json.loads(packet.output.read_bytes()), 'Published training report differs')
    return dict(trainingWholeSeries=report['trainingWholeSeries'], newlyCoveredMaps=report['newlyCoveredMaps'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('capture', 'clocks', 'write', 'verify'))
    parser.add_argument('--batch', choices=PACKETS, default='first')
    parser.add_argument('--archive-root', type=Path, default=Path('.tools'))
    args = parser.parse_args()
    print(json.dumps(review(args.mode, args.archive_root, PACKETS[args.batch])))
